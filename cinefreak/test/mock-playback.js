/* The playback chain, end to end, without needing a real Turnstile.
 *
 * Runs plugin.js in the CLI's sandbox shape (vm context, no fetch) and fakes only
 * what a headless machine cannot have:
 *
 *   solveCaptcha()                    -> a token the stubbed hosts accept
 *   cinecloud.top/f/<token>           -> the file page (it only needs its site key)
 *   cinecloud.top/f/<token>/n         -> {n:"<nonce>"}
 *   cinecloud.top/f/<token>/unlock    -> {ok:true, html:"<a href='/f/<server>'>…"}
 *   cinecloud.top/f/<server>          -> 206 video/mp4 with a Content-Range
 *   /wp-json/cf/v1/pl/<key>           -> {state:"ready", url:"<player page>"}   (§11 route)
 *   hub.vidzer.me/player/<ticket>     -> a player page carrying an HLS source    (§11 route)
 *
 * Everything else — the real CineFreak pages, the dataset, the ?cfep= mapping, the
 * quality/size reading, the teaser guard, the ranged GET — runs for real.
 *
 *   node test/mock-playback.js            # every case
 *   node test/mock-playback.js movie      # one case
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const https = require('https');

const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'));
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* ---- a real network for cinefreak.ch, a stage for everything else -------- */
function get(url, hdrs) {
    return new Promise((resolve) => {
        const lib = url.startsWith('https:') ? https : http;
        const req = lib.request(url, { method: 'GET', headers: hdrs || {} }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                res.resume();
                return resolve(get(new URL(res.headers.location, url).href, hdrs));
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                body: Buffer.concat(chunks).toString('utf8'),
                headers: res.headers
            }));
        });
        req.on('error', (e) => resolve({ status: 0, body: String(e), headers: {} }));
        req.end();
    });
}

let captchaCalls = [];
let unlocked = [];
let mode = 'real';          // 'real' | 'teaser' | 'offline'
let playerUp = true;        // the §11 play API route (off in the cases that test the fallback)
let currentCase = null;

const SITE_KEY = '0x4AAAAAAFUBbDesHlySPLsN';
const SERVER_A = 'https://cinecloud.top/f/srv_' + 'A1'.repeat(18);
const SERVER_B = 'https://cinecloud.top/f/srv_' + 'B2'.repeat(18);
const PLAYER_PAGE = 'https://hub.vidzer.me/player/tk_' + '9f3a'.repeat(6);
/* each case gets its own media URL: the plugin caches page text for 20 min, so a
 * shared address would hand case 2 the answer case 1 fetched */
const caseTag = () => (currentCase ? String(currentCase.name).replace(/[^a-z0-9]+/gi, '') : 'x');
const MEDIA_URL = () => 'https://edge.vidzer.me/hls/x/index.m3u8?token=' + caseTag();
const SEG_BASE = 'https://johnny.vidzer.me/hls/abc123/';
const PLAYER_HTML = () => '<!doctype html><html><body><script>jwplayer("p").setup({sources:[{file:' +
    '"' + MEDIA_URL().replace(/\//g, '\\/') + '"}]});</script></body></html>';
const SHELL_HTML = '<!doctype html><html><body><main class="stage"><div id="player" ' +
    'data-default="2" data-gw="https://studio-hub.vidzer.me"></div></main>' +
    '<script src="/player/player.js"></script></body></html>';

const FILE_PAGE = '<!doctype html><html><body><div class="cf-turnstile" data-sitekey="' + SITE_KEY +
    '"></div><div id="download-buttons-container"></div></body></html>';

const sandbox = Object.create(null);
sandbox.manifest = MANIFEST;
sandbox.console = { log: (...a) => console.log('  [JS]', ...a), error: (...a) => console.error('  [JS ERR]', ...a) };
sandbox.URL = URL;
sandbox.Buffer = Buffer;
sandbox.setTimeout = setTimeout;
sandbox.clearTimeout = clearTimeout;
sandbox.setInterval = setInterval;
sandbox.clearInterval = clearInterval;
sandbox.atob = (s) => Buffer.from(s, 'base64').toString('binary');
sandbox.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
sandbox.globalThis = sandbox;
sandbox.solveCaptcha = async (siteKey, url) => {
    captchaCalls.push({ siteKey, url });
    return 'FAKE-TS-TOKEN';
};

/* 19.6 GB, the size the 4K rows carry — a real answer, not a teaser */
const BIG = 21045339750;

let flaked = false;
let pageTries = 0;
sandbox.http_get = async (url, hdrs) => {
    if (mode === 'flaky' && url === MOVIE && !flaked) {      // one bad answer, then fine
        flaked = true;
        return { status: 500, body: 'oops', headers: {} };
    }
    if (mode === 'dead500' && /dune-part-three/.test(url)) {  // the page is simply down
        pageTries++;
        return { status: 500, body: 'oops', headers: {} };
    }
    if (/^https:\/\/cinecloud\.top\/f\/srv_/.test(url)) {           // a server button
        if (mode === 'teaser') {
            return {
                status: 206,
                body: '\u0000\u0000\u0000 ftypisom',
                headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-1023/271708' }
            };
        }
        return {
            status: 206,
            body: '\u0000\u0000\u0000 ftypisom',
            headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-1023/' + BIG }
        };
    }
    if (/^https:\/\/cinecloud\.top\/f\/[^/]+\/n$/.test(url)) {
        return { status: 200, body: '{"n":"NONCE123"}', headers: { 'content-type': 'application/json' } };
    }
    if (/^https:\/\/cinecloud\.top\/f\/[^/]+$/.test(url)) {         // the file page itself
        return { status: 200, body: FILE_PAGE, headers: { 'content-type': 'text/html' } };
    }
    if (/^https:\/\/(hub\.vidzer\.me|streambox\.one)\//.test(url)) {
        if (!playerUp) return { status: 404, body: 'none', headers: {} };
        if (mode === 'shell') return { status: 200, body: SHELL_HTML, headers: { 'content-type': 'text/html' } };
        return { status: 200, body: PLAYER_HTML(), headers: { 'content-type': 'text/html' } };
    }
    if (/^https:\/\/edge\.vidzer\.me\/hls\/x\/index\.m3u8/.test(url)) {
        if (mode === 'placeholder') {          // the hub's shell: 900 identical segments
            const out = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-PLAYLIST-TYPE:VOD'];
            for (let i = 0; i < 900; i++) {
                out.push('#EXTINF:6.000,');
                out.push(SEG_BASE + 'seg_' + String(i).padStart(5, '0') + '.ts');
            }
            out.push('#EXT-X-ENDLIST');
            return { status: 200, body: out.join('\n'), headers: { 'content-type': 'application/vnd.apple.mpegurl' } };
        }
        return { status: 206, body: '#EXTM3U\n#EXT-X-VERSION:3\n', headers: { 'content-type': 'application/vnd.apple.mpegurl' } };
    }
    if (/^https:\/\/johnny\.vidzer\.me\/hls\/abc123\/seg_/.test(url)) {
        return { status: 206, body: 'G@', headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-1/56400' } };
    }
    return get(url, hdrs || { 'User-Agent': UA });
};

sandbox.http_post = async (url, hdrs, body) => {
    if (/\/unlock$/.test(url)) {
        unlocked.push({ url, body });
        if (mode === 'offline' || mode === 'placeholder' || mode === 'shell') {
            return { status: 200, body: '{"ok":false,"message":"This link has expired"}', headers: {} };
        }
        if (!/ts=FAKE-TS-TOKEN/.test(body)) {
            return { status: 200, body: '{"ok":true,"html":"<a class=\\"btn btn-stream\\" href=\\"/f/srv_t\\">Stream Online</a>"}', headers: {} };
        }
        const html = '<a class="btn btn-sm server-btn btn-fast" href="' + SERVER_A.replace('https://cinecloud.top', '') +
            '">FAST CLOUD [FSL]</a>' +
            '<a class="btn btn-sm server-btn btn-stream" href="' + SERVER_B.replace('https://cinecloud.top', '') +
            '">Stream Online</a>';
        return { status: 200, body: JSON.stringify({ ok: true, html: html }), headers: {} };
    }
    if (/\/wp-json\/cf\/v1\/pl\//.test(url)) {
        if (!playerUp) return { status: 404, body: '{}', headers: {} };
        if (mode === 'placeholder') {                        // the site's own "not now" answer
            return { status: 200, body: '{"state":"limited","message":"Daily limit reached"}', headers: {} };
        }
        if (!/ts=FAKE-TS-TOKEN/.test(body)) return { status: 401, body: '{"need":"ts"}', headers: {} };
        return {
            status: 200,
            body: JSON.stringify({ state: 'ready', url: PLAYER_PAGE }),
            headers: { 'content-type': 'application/json' }
        };
    }
    return { status: 404, body: '{}', headers: {} };
};

const entityDefs = `
class Actor { constructor(p) { Object.assign(this, p); } }
class Trailer { constructor(p) { Object.assign(this, p); } }
class NextAiring { constructor(p) { Object.assign(this, p); } }
class MultimediaItem { constructor(p) { Object.assign(this, { type:'movie', status:'ongoing', playbackPolicy:'none', isAdult:false, streams:[], syncData:{}, ...p }); } }
class Episode { constructor(p) { Object.assign(this, { season:0, episode:0, dubStatus:'none', playbackPolicy:'none', streams:[], ...p }); } }
class StreamResult { constructor({url, source, quality, headers, subtitles}) { this.url=url; this.source=source||'Auto'; this.quality=quality; this.headers=headers; this.subtitles=subtitles; } }
`;
const PLUGIN_SRC = fs.readFileSync(path.join(__dirname, '..', 'plugin.js'), 'utf8');

/* plugin.js caches page text for 20 minutes; one context per case keeps case 2
 * from being answered by case 1's cache */
function freshCtx() {
    const box = Object.assign(Object.create(null), sandbox);
    box.globalThis = box;
    const c = vm.createContext(box);
    vm.runInContext(entityDefs, c);
    vm.runInContext(PLUGIN_SRC, c, { timeout: 5000 });
    return c;
}

const MOVIE = 'https://cinefreak.ch/udta-teer-2026-full-movie-download/';
const EPISODE = 'https://cinefreak.ch/bigg-boss-2026-full-series-download/?cfep=es20e103';
const OTHER_MOVIE = 'https://cinefreak.ch/dune-part-three-2026-hindi-full-movie-download/';

const cases = [
    {
        name: 'movie · file host',
        url: MOVIE,
        // both candidate tokens unlock to the same server here, so one row survives the dedupe
        expect: (s) => s.length === 1 &&
            /^https:\/\/cinecloud\.top\/f\/srv_/.test(s[0].url) &&
            s[0].quality === 1080 &&                      // the 1080p watch row is the default, not the 4K one
            s[0].source === 'CineFreak · 1080p' &&
            s[0].url === SERVER_B               // "Stream Online" is preferred over FSL
    },
    {
        name: 'episode · file host',
        url: EPISODE,
        expect: (s) => s.length >= 1 && s.every((x) => /^https:\/\/cinecloud\.top\/f\/srv_/.test(x.url))
    },
    {
        name: 'teaser refused',
        url: OTHER_MOVIE,
        mode: 'teaser',
        playerApi: false,
        expect: (s) => s.length === 1 &&
            /^CineFreak b\d+ · .*teaser/.test(s[0].source) &&
            s[0].url === OTHER_MOVIE
    },
    {
        name: 'DIRECT player - real HLS',
        url: MOVIE,
        mode: 'teaser',                 // the file host refuses, so only DIRECT can answer
        expect: (s) => s.length === 1 && s[0].source === 'StreamBox' && s[0].url === MEDIA_URL()
    },
    {
        name: 'DIRECT player - shell refused',
        url: MOVIE,
        mode: 'placeholder',            // the hub answers with its 900 x 56 400 B shell
        expect: (s) => s.length === 1 &&
            /^CineFreak b\d+ · /.test(s[0].source) &&
            /placeholder playlist/.test(s[0].source) &&
            /streambox\.one/.test(s[0].source)
    },
    {
        name: 'DIRECT player - shell page, no media',
        url: OTHER_MOVIE,
        mode: 'shell',
        playerApi: false,
        expect: (s) => s.length === 1 &&
            /^CineFreak b\d+ · /.test(s[0].source) &&
            /hub player needs a browser/.test(s[0].source) &&
            /hub\.vidzer\.me/.test(s[0].source)
    },
    {
        name: 'page 500 then 200',
        url: MOVIE,
        mode: 'flaky',                  // first GET fails, the retry carries the call
        expect: (s) => s.length === 1 && /^https:\/\/cinecloud\.top\/f\/srv_/.test(s[0].url)
    },
    {
        name: 'page 500 twice',
        url: OTHER_MOVIE,
        mode: 'dead500',
        expectFail: true,               // a clean one-line failure, not a stack
        expectTries: 4,                 // the whole retry ladder, then give up
        expect: (s) => s.length === 0
    },
    {
        name: 'unlock says expired',
        url: 'https://cinefreak.ch/mousehunt-1997-web-dl-dual-audio-full-movie-download-cinefreak/',
        mode: 'offline',
        playerApi: false,
        expect: (s) => s.length === 1 && /^CineFreak b\d+ · This link has expired/.test(s[0].source)
    }
];

const only = process.argv[2];
let failed = 0;

(async () => {
    for (const c of cases) {
        if (only && c.name !== only) continue;
        captchaCalls = [];
        unlocked = [];
        mode = c.mode || 'real';
        playerUp = c.playerApi !== false;
        currentCase = c;
        flaked = false;
        pageTries = 0;

        const ctx = freshCtx();
        const res = await new Promise((resolve) => ctx.loadStreams(c.url, resolve));
        const streams = (res && res.data) || [];
        const problems = [];

        if (c.expectFail) {
            if (!res || res.success !== false) problems.push('expected a clean failure');
            else if (/https?:\/\//.test(res.message || '')) problems.push('message still carries a URL: ' + res.message);
            if (c.expectTries && pageTries !== c.expectTries) problems.push('tried ' + pageTries + 'x, expected ' + c.expectTries);
        } else if (!res || res.success !== true) {
            problems.push('loadStreams failed: ' + (res && res.message));
        }
        // worst case: one solve per candidate (2) + one retry + one for the site
        // player. A happy path solves exactly once.
        if (captchaCalls.length > 4) problems.push('solveCaptcha called ' + captchaCalls.length + 'x (expected <= 4)');
        if (captchaCalls[0] && !/^0x4/.test(captchaCalls[0].siteKey || '')) {
            problems.push('wrong site key: ' + captchaCalls[0].siteKey);
        }
        if (c.mode !== 'offline' && unlocked.some((u) => !/ts=FAKE-TS-TOKEN/.test(u.body))) {
            problems.push('an unlock call went out without a token');
        }
        const pageRows = streams.filter((x) => /^https:\/\/cinefreak\.ch\//.test(x.url) && !/^CineFreak b\d+ · /.test(x.source));
        if (pageRows.length) problems.push('page links handed to the player: ' + pageRows.length);
        if (!c.expect(streams)) problems.push('unexpected streams: ' + JSON.stringify(streams.map((x) => [x.source, x.url, x.quality])));

        console.log(`\n=== ${c.name}  ${c.url}`);
        console.log('    captcha:', JSON.stringify(captchaCalls[0] || null));
        console.log('    unlock calls:', unlocked.length);
        streams.forEach((x) => console.log(`    · ${x.source} [q=${x.quality}] ${x.url}`));
        if (problems.length) {
            failed++;
            console.log('    FAILED:\n      - ' + problems.join('\n      - '));
        } else {
            console.log('    OK');
        }
    }

    /* no solver at all (what `skystream test` and an old build see) ---------- */
    if (!only) {
        const noCaptcha = freshCtx();
        vm.runInContext('globalThis.solveCaptcha = undefined;', noCaptcha);
        mode = 'real';
        playerUp = false;
        const res = await new Promise((resolve) =>
            noCaptcha.loadStreams('https://cinefreak.ch/dark-2017-season-01-full-series-download/?cfep=es01e02', resolve));
        const streams = (res && res.data) || [];
        const ok = res.success === true && streams.length === 1 && /^CineFreak b\d+ · no captcha API/.test(streams[0].source);
        console.log('\n=== no solveCaptcha (CLI)');
        streams.forEach((x) => console.log(`    · ${x.source} ${x.url}`));
        if (!ok) {
            failed++;
            console.log('    FAILED: expected the "no captcha API" row first');
        } else {
            console.log('    OK');
        }
    }

    console.log(failed ? `\n${failed} case(s) failed` : '\nall cases passed');
    process.exitCode = failed ? 1 : 0;
})();

/* Replay a saved page — no network to cinefreak.ch at all.
 *
 * For when the site's edge is resetting this machine's TLS connections: this runs
 * the real plugin.js against a byte-for-byte copy of the Udta Teer page
 * (test/fixtures/udta-teer.html, saved 2026-12-20, 209 794 B) and stubs only the
 * hosts the plugin talks to afterwards.
 *
 *   node test/offline.js
 *
 * Exits non-zero only if the plugin's own logic is wrong. If this passes and the
 * live test fails, the failure is the connection, not the plugin.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PAGE = fs.readFileSync(path.join(__dirname, 'fixtures', 'udta-teer.html'), 'utf8');
const PLUGIN = fs.readFileSync(path.join(ROOT, 'plugin.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

const calls = [];
const captchas = [];

/* what the plugin asks for, and what it gets back ------------------------- */
function answer(url) {
    calls.push(url);

    if (/^https:\/\/cinefreak\.ch\/udta-teer-2026-full-movie-download\/$/.test(url)) {
        return { status: 200, body: PAGE, headers: { 'content-type': 'text/html' } };
    }
    if (/^https:\/\/cinecloud\.top\/f\/[^/]+$/.test(url)) {
        return {
            status: 200,
            body: '<!doctype html><html><body><div class="cf-turnstile" ' +
                  'data-sitekey="0x4AAAAAAFUBbDesHlySPLsN"></div></body></html>',
            headers: { 'content-type': 'text/html' }
        };
    }
    if (/^https:\/\/cinecloud\.top\/f\/[^/]+\/n$/.test(url)) {
        return { status: 200, body: '{"n":"NONCE"}', headers: { 'content-type': 'application/json' } };
    }
    if (/^https:\/\/streambox\.one\/e\//.test(url)) {
        // the real wall: a 2 KB JS shell with no media address in it
        return {
            status: 200,
            body: '<!doctype html><html><body><main class="stage"><div id="player" ' +
                  'data-gw="https://studio-hub.vidzer.me" data-default="sb-38"></div></main>' +
                  '<script src="/player/player.js"></script></body></html>',
            headers: { 'content-type': 'text/html' }
        };
    }
    if (/^https:\/\/cinefreak\.ch\/wp-json\/cf\/v1\/pl\//.test(url)) {
        return { status: 401, body: '{"need":"ts"}', headers: { 'content-type': 'application/json' } };
    }
    // anything else: a quiet 404, so a route that should not run cannot "pass"
    return { status: 404, body: 'not here', headers: {} };
}

const box = Object.create(null);
box.manifest = MANIFEST;
box.console = { log: (...a) => console.log('  [JS]', ...a), error: (...a) => console.error('  [JS ERR]', ...a) };
box.URL = URL;
box.Buffer = Buffer;
box.setTimeout = setTimeout;
box.clearTimeout = clearTimeout;
box.setInterval = setInterval;
box.clearInterval = clearInterval;
box.atob = (s) => Buffer.from(s, 'base64').toString('binary');
box.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
box.http_get = async (url) => answer(url);
box.http_post = async (url, headers, body) => {
    calls.push('POST ' + url);
    if (/\/unlock$/.test(url)) {
        // no usable token in this harness: the site's own refusal
        return { status: 200, body: '{"ok":false,"message":"This link has expired"}', headers: {} };
    }
    return { status: 401, body: '{"need":"ts"}', headers: {} };
};
box.solveCaptcha = async (siteKey, url) => { captchas.push({ siteKey, url }); return 'OFFLINE-TOKEN'; };
box.globalThis = box;

const entities = `
class Actor { constructor(p) { Object.assign(this, p); } }
class Trailer { constructor(p) { Object.assign(this, p); } }
class NextAiring { constructor(p) { Object.assign(this, p); } }
class MultimediaItem { constructor(p) { Object.assign(this, { type:'movie', status:'ongoing', playbackPolicy:'none', isAdult:false, streams:[], syncData:{}, ...p }); } }
class Episode { constructor(p) { Object.assign(this, { season:0, episode:0, dubStatus:'none', playbackPolicy:'none', streams:[], ...p }); } }
class StreamResult { constructor({url, source, quality, headers, subtitles}) { this.url=url; this.source=source||'Auto'; this.quality=quality; this.headers=headers; this.subtitles=subtitles; } }
`;
const ctx = vm.createContext(box);
vm.runInContext(entities, ctx);
vm.runInContext(PLUGIN, ctx, { timeout: 5000 });

const URL_ = 'https://cinefreak.ch/udta-teer-2026-full-movie-download/';

(async () => {
    let failed = 0;

    /* 1. the details page still parses out of the saved HTML ------------- */
    const item = await new Promise((r) => ctx.load(URL_, r));
    const title = item && item.data && item.data.title;
    const eps = item && item.data && item.data.episodes ? item.data.episodes.length : 0;
    const streams = item && item.data && item.data.episodes && item.data.episodes[0]
        ? item.data.episodes[0].streams.length : 0;
    console.log('\n=== load');
    console.log('    title  :', title);
    console.log('    episodes:', eps, ' streams on ep1:', streams);
    if (!item || item.success !== true) { console.log('    FAILED: load said', item && item.message); failed++; }
    else if (!/Udta Teer/.test(title || '')) { console.log('    FAILED: wrong title'); failed++; }
    else if (!streams) { console.log('    FAILED: no streams parsed'); failed++; }

    /* 2. playback: one honest row, and the streambox address in it ------- */
    calls.length = 0;
    const res = await new Promise((r) => ctx.loadStreams(URL_, r));
    const out = (res && res.data) || [];
    console.log('\n=== loadStreams');
    out.forEach((x) => console.log('    ·', x.source));
    console.log('    hosts touched:', [...new Set(calls.map((c) => String(c).replace(/^POST /, '')
        .replace(/^https?:\/\/([^/]+).*$/, '$1')))].join(', '));

    if (!res || res.success !== true) { console.log('    FAILED: loadStreams said', res && res.message); failed++; }
    else if (out.length !== 1) { console.log('    FAILED: expected exactly 1 row, got ' + out.length); failed++; }
    else if (!/^CineFreak b\d+ · /.test(out[0].source)) { console.log('    FAILED: no build stamp'); failed++; }
    else if (/^https:\/\/cinefreak\.ch\//.test(out[0].url) === false) { console.log('    FAILED: row URL is not the page'); failed++; }
    else if (/Download · |Watch Online · /.test(out[0].source)) { console.log('    FAILED: page links leaked into the row'); failed++; }
    else if (!/streambox\.one\/e\//.test(out[0].source)) { console.log('    FAILED: the direct address is missing from the row'); failed++; }
    else if (/Not a video|Unplayable/.test(out[0].source)) { console.log('    FAILED: forbidden wording'); failed++; }
    else console.log('    OK');

    console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed (no network to cinefreak.ch used)');
    process.exitCode = failed ? 1 : 0;
})();

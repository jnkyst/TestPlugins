/* Faithful reproduction of `skystream test`:
 * a Node vm context with the SkyStream bridge globals and NO fetch, exactly like
 * skystream-cli (dist/index.js: vm.createContext + http_get/http_post, no fetch).
 *
 *   node test/cli-sandbox.js getHome
 *   node test/cli-sandbox.js search dune
 *   node test/cli-sandbox.js load https://cinefreak.ch/dark-2017-season-01-full-series-download/
 *   node test/cli-sandbox.js loadStreams https://cinefreak.ch/dune-part-three-2026-hindi-full-movie-download/
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const https = require('https');

const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'));

/* ---- bridge HTTP: what the CLI's http_get/http_post wrap ------------------ */
function rawRequest(url, { method = 'GET', headers = {}, body = null } = {}, redirects = 0) {
    return new Promise((resolve) => {
        const lib = url.startsWith('https:') ? https : http;
        const req = lib.request(url, { method, headers }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
                res.resume();
                return resolve(rawRequest(new URL(res.headers.location, url).href,
                    { method, headers, body }, redirects + 1));
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                statusCode: res.statusCode,
                body: Buffer.concat(chunks).toString('utf8'),
                headers: res.headers
            }));
        });
        req.on('error', (e) => resolve({ status: 500, statusCode: 500, body: e.message, headers: {} }));
        req.setTimeout(25000, () => { req.destroy(new Error('timeout')); });
        if (body) req.write(body);
        req.end();
    });
}

const http_get = (url, headersOrOptions = {}) => {
    let headers = headersOrOptions && (headersOrOptions.headers || headersOrOptions.body)
        ? headersOrOptions.headers : headersOrOptions;
    headers = { ...(headers || {}) };
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
        headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
            '(KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36';
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
        headers['Accept-Encoding'] = 'identity';
    }
    return rawRequest(url, { method: 'GET', headers });
};

const http_post = (url, headers = {}, body = null) => rawRequest(url, { method: 'POST', headers: headers || {}, body });

/* ---- entity classes, same as the CLI's injected entityDefs --------------- */
const entityDefs = `
class Actor { constructor(p) { Object.assign(this, p); } }
class Trailer { constructor(p) { Object.assign(this, p); } }
class NextAiring { constructor(p) { Object.assign(this, p); } }
class MultimediaItem { constructor(p) { Object.assign(this, { type:'movie', status:'ongoing', playbackPolicy:'none', isAdult:false, streams:[], syncData:{}, ...p }); } }
class Episode { constructor(p) { Object.assign(this, { season:0, episode:0, dubStatus:'none', playbackPolicy:'none', streams:[], ...p }); } }
class StreamResult { constructor({url, source, quality, headers, subtitles}) { this.url=url; this.source=source||'Auto'; this.quality=quality; this.headers=headers; this.subtitles=subtitles; } }
globalThis.CloudStream = { getLanguage: () => 'en', getRegion: () => 'US' };
globalThis.parseHtml = async function (html) { throw new Error('JSDOM not available in this harness'); };
`;

const sandbox = Object.create(null);
sandbox.manifest = MANIFEST;
sandbox.console = { log: (...a) => console.log('  [JS]', ...a), error: (...a) => console.error('  [JS ERR]', ...a) };
sandbox.http_get = http_get;
sandbox.http_post = http_post;
sandbox.atob = (s) => Buffer.from(s, 'base64').toString('binary');
sandbox.btoa = (s) => Buffer.from(s, 'binary').toString('base64');
sandbox.URL = URL;
sandbox.Buffer = Buffer;
sandbox.setTimeout = setTimeout;
sandbox.clearTimeout = clearTimeout;
sandbox.setInterval = setInterval;
sandbox.clearInterval = clearInterval;
sandbox.globalThis = sandbox;

const ctx = vm.createContext(sandbox);
vm.runInContext(entityDefs, ctx);

const js = fs.readFileSync(path.join(__dirname, '..', 'plugin.js'), 'utf8');
vm.runInContext(`try {\n${js}\n} catch (e) { console.error('Critical Runtime Error: ' + e.stack); }`, ctx,
    { timeout: 5000 });

const fnName = process.argv[2] || 'getHome';
const arg = process.argv[3] || '';
const fn = ctx.globalThis[fnName];
if (typeof fn !== 'function') {
    console.error('Error: exported function not found:', fnName);
    process.exit(1);
}

const t0 = Date.now();
const done = (res) => {
    console.log(`\n--- ${fnName}${arg ? '(' + arg + ')' : ''} --- ${Date.now() - t0} ms`);
    if (res && res.success === false) {
        console.log('Status: FAILED');
        console.log('Error Code:', res.errorCode);
        console.log('Message:', res.message);
        process.exitCode = 1;
        return;
    }
    console.log('Status: OK');
    const d = res && res.data;
    if (Array.isArray(d) && d.length && d[0].source !== undefined) {
        console.log('streams:', d.length);
        d.forEach((s) => console.log(' *', s.source, '|', String(s.url).slice(0, 200)));
    } else if (Array.isArray(d)) {
        console.log('items:', d.length);
        d.slice(0, 5).forEach((i) => console.log(' *', i.type, '|', String(i.title).slice(0, 60), '|',
            (i.episodes || []).length + 'ep', (i.streams || []).length + 'st', '|', String(i.url).slice(0, 100)));
    } else if (d && typeof d === 'object' && !d.url && !d.title) {
        Object.entries(d).forEach(([k, v]) => console.log(' ', k + ':', v.length, 'items'));
    } else if (d) {
        console.log(JSON.stringify({
            title: d.title, type: d.type, year: d.year, score: d.score, duration: d.duration,
            episodes: (d.episodes || []).length,
            firstEpisode: (d.episodes || [])[0] && {
                name: d.episodes[0].name, season: d.episodes[0].season, episode: d.episodes[0].episode,
                url: d.episodes[0].url, streams: d.episodes[0].streams.map((s) => s.source)
            },
            streams: (d.streams || []).map((s) => s.source + ' -> ' + s.url.slice(0, 55)),
            recommendations: (d.recommendations || []).length
        }, null, 1));
    }
};

if (fnName === 'getHome') fn(done);
else fn(arg, done);

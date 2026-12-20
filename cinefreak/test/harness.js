/* Local test harness: stubs the SkyStream globals and runs the four entry points
 * against the live site.   node test/harness.js  */
const fs = require('fs');
const path = require('path');

globalThis.manifest = { baseUrl: 'https://cinefreak.ch/' };

class MultimediaItem { constructor(o) { Object.assign(this, o); } }
class Episode { constructor(o) { Object.assign(this, o); } }
class StreamResult { constructor(o) { Object.assign(this, o); } }
class Trailer { constructor(o) { Object.assign(this, o); } }
class Actor { constructor(o) { Object.assign(this, o); } }
class NextAiring { constructor(o) { Object.assign(this, o); } }
globalThis.MultimediaItem = MultimediaItem;
globalThis.Episode = Episode;
globalThis.StreamResult = StreamResult;
globalThis.Trailer = Trailer;
globalThis.Actor = Actor;
globalThis.NextAiring = NextAiring;

const src = fs.readFileSync(path.join(__dirname, '..', 'plugin.js'), 'utf8');
eval(src);

const j = (x) => JSON.stringify(x, null, 1);
const summarizeItem = (i) => ({
  title: i.title, type: i.type, url: i.url, poster: (i.posterUrl || '').slice(0, 80),
  year: i.year, score: i.score, duration: i.duration,
  description: (i.description || '').slice(0, 160),
  banner: (i.bannerUrl || '').slice(0, 90),
  recommendations: (i.recommendations || []).length,
  trailers: (i.trailers || []).map(t => t.url),
  tags: (i.tags || []).slice(0, 6),
  episodes: (i.episodes || []).length,
  streams: (i.streams || []).map(s => s.source + ' -> ' + s.url.slice(0, 60)),
  firstEp: (i.episodes || [])[0] && {
    name: i.episodes[0].name, season: i.episodes[0].season, episode: i.episodes[0].episode,
    url: i.episodes[0].url,
    streams: (i.episodes[0].streams || []).map(s => s.source)
  }
});

const call = (fn, ...args) => new Promise((resolve) => fn(...args, resolve));

(async () => {
  const which = process.argv[2] || 'all';

  if (which === 'all' || which === 'home') {
    const t = Date.now();
    const r = await call(getHome);
    console.log('=== getHome', r.success ? 'OK' : 'FAIL', Date.now() - t, 'ms');
    if (!r.success) console.log(r.message);
    else for (const [k, v] of Object.entries(r.data)) {
      console.log(` ${k}: ${v.length} items | first: ${v[0] && v[0].title.slice(0, 60)} | ${v[0] && v[0].type}`);
    }
  }

  if (which === 'all' || which === 'search') {
    const t = Date.now();
    const r = await call(search, 'dune');
    console.log('\n=== search("dune")', r.success ? 'OK' : 'FAIL', Date.now() - t, 'ms', '->', r.data && r.data.length, 'results');
    if (r.success) r.data.slice(0, 4).forEach(i => console.log(' *', i.type, '|', i.title.slice(0, 70), '|', i.url));
    else console.log(r.message);
  }

  if (which === 'all' || which === 'load') {
    for (const u of ['https://cinefreak.ch/dune-part-three-2026-hindi-full-movie-download/',
                     'https://cinefreak.ch/dark-2017-season-01-full-series-download/']) {
      const t = Date.now();
      const r = await call(load, u);
      console.log('\n=== load', u, r.success ? 'OK' : 'FAIL', Date.now() - t, 'ms');
      if (r.success) console.log(j(summarizeItem(r.data)));
      else console.log(r.message);
    }
  }

  if (which === 'all' || which === 'streams') {
    const t = Date.now();
    const r = await call(loadStreams, 'https://cinefreak.ch/dune-part-three-2026-hindi-full-movie-download/');
    console.log('\n=== loadStreams (movie)', r.success ? 'OK' : 'FAIL', Date.now() - t, 'ms');
    if (r.success) r.data.forEach(s => console.log(' *', s.source, '|', s.url.slice(0, 90)));
    else console.log(r.message);

    // episode url taken from load()
    const d = await call(load, 'https://cinefreak.ch/dark-2017-season-01-full-series-download/');
    const ep = d.data && d.data.episodes && d.data.episodes[1];
    if (ep) {
      const t2 = Date.now();
      const s2 = await call(loadStreams, ep.url);
      console.log('\n=== loadStreams (episode)', s2.success ? 'OK' : 'FAIL', Date.now() - t2, 'ms', ep.url);
      if (s2.success) s2.data.forEach(s => console.log(' *', s.source, '|', s.url.slice(0, 90)));
      else console.log(s2.message);
    }
  }
})();

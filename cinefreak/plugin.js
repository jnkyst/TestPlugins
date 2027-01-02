(function () {
    'use strict';

    /**
     * CineFreak – SkyStream plugin
     * Source site: https://cinefreak.ch/ (WordPress + custom "cinefreakv2" theme)
     *
     * What the site actually exposes (verified against live HTML, 2026-12-18):
     *  - Home / category pages  : <a class="movie-card"> grid  (30 per page)
     *  - Search                 : POST /search-api.php (st=1) -> { k }, then
     *                             GET  /search-api.php?q=<q>&pg=<n>  with header X-CF-ST: k
     *                             -> { results:[{t,l,i,c,q,d}], page, total_pages, suggested }
     *  - Detail page (movie)    : h1 .pt-main / .pt-sub, .poster-image img, .cf-click-play
     *                             background-image (backdrop), data-yt (trailer),
     *                             "Movie Details & Info" block (IMDb, runtime, genres,
     *                             quality …), download block: h4.movie-title + a.dlbtn-*
     *  - Detail page (series)   : same header, plus <section id="cfSeries"> with one
     *                             <div class="cft-it" data-k="…"> row per episode
     *                             (a.cfs-watch + a.cfs-dl per quality)
     *  - Playback               : the in-page player calls a Turnstile-gated endpoint
     *                             (/wp-json/cf/v1/pl/<opaque>) and then loads
     *                             hub.vidzer.me / streambox.one player pages.
     *                             => there is NO direct .m3u8/.mp4 in the HTML and the
     *                             player API answers 401 {"need":"ts"} without a valid
     *                             Cloudflare Turnstile token, which a sandboxed plugin
     *                             cannot mint. The plugin therefore hands out the site's
     *                             own "Watch Online" / "Download" endpoints.
     *
     * Two SkyStream rules learned from the app's own source (not the site):
     *  - Play is enabled only when details.episodes is non-empty
     *    (DetailsActionButtons -> onPressed: `details.episodes!.isNotEmpty`),
     *    so a movie must return exactly one episode carrying its links.
     *  - playbackPolicy is a label, not a switch: the app shows it as a badge
     *    next to the rating and hides it for "none". It never disables Play.
     */

    // ------------------------------------------------------------------ config

    // Bump on every shipped change: the details page shows it as a tag, so a
    // screenshot tells us which bundle the app is actually running.
    var BUILD = 37;

    // What a caller should see when a step fails. The old code reported
    // `e.stack`, which the deploy step minifies into something like
    // "A@ async Le@" — a screenshotted error that names neither the step nor
    // the reason. Always report the step and the message.
    /** one retry is worth having: cinefreak.ch answers 500 now and then */
    function pause(ms) {
        return new Promise(function (r) {
            if (typeof setTimeout === 'function') setTimeout(r, ms); else r();
        });
    }

    /** the first line of an error body, for the log only */
    function bodyHint(res) {
        var b = String((res && (res.body || res.data)) || '');
        if (!b) return '';
        return b.replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
    }

    /** dodge a cache entry poisoned against one exact URL */
    function buster(url, n) {
        return url + (url.indexOf('?') === -1 ? '?' : '&') + 'ss=' + (n + 1);
    }

    /** the site's own sentences are long; a row is not */
    function brief(text) {
        var t = String(text || '')
            .replace(/^\/+/, '')
            .replace(/,?\s*open the (?:movie|episode|title)?\s*page on[^.]*\.?/i, '')
            .replace(/\s+/g, ' ')
            .trim();
        return t.replace(/[.,;·]+$/, '');
    }

    function shortMsg(text) {
        return String(text || '').replace(/https?:\/\/\S+/g, '')
            .replace(/\s+for\s*$/i, '').replace(/\s+/g, ' ').trim().slice(0, 48);
    }

    function errText(step, e) {
        var msg = (e && (e.message || e.msg)) ? (e.message || e.msg) : String(e);
        return step + ': ' + msg;
    }

    // A title from the URL slug, for when the page cannot be read at all
    // (blocked, challenged, down). Better a rough name on a page you can still
    // press Play on than a hard failure before anything is shown.
    function slugTitle(url) {
        var slug = String(url || '').replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() || '';
        slug = slug.replace(/%(\w\w)/g, ' ').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!slug) return '';
        var noise = /^(full|movies?|download|downloads|hd|web|dl|webdl|web-dl|hindi|english|dubbed|dual|audio|movie|watch|online|free|series|season|episode|ep|cinefreak|480p|720p|1080p|2160p|4k|hevc|bluray|hdcam|hq|cam|rip)$/i;
        var words = slug.split(' ').filter(function (w) { return w && !noise.test(w); });
        if (!words.length) words = slug.split(' ');
        var out = words.map(function (w) {
            return /^(hd|fhd|uhd|4k|2k|8k|tv|uk|us|ii|iii|iv|vs)$/i.test(w) ? w.toUpperCase()
                : w.charAt(0).toUpperCase() + w.slice(1);
        }).join(' ');
        var year = (slug.match(/\b(?:19|20)\d\d\b/) || [])[0];
        if (year && out.indexOf(year) === -1) out += ' (' + year + ')';
        return out;
    }

    function trace(msg) {
        try {
            if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
                console.log('[cinefreak] ' + msg);
            }
        } catch (e) { /* no console in this engine */ }
    }

    var DEFAULT_SITE = 'https://cinefreak.ch';
    var UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

    // Home rows that are built by scraping a category page (besides the home page itself).
    var HOME_ROWS = [
        ['WEB Series', 'web-series'],
        ['Hindi Movies', 'hindi-movies'],
        ['English Movies', 'english-movies'],
        ['Dual Audio', 'dual-audio'],
        ['Bangla Movies', 'bangla-movies']
    ];

    var CACHE_TTL = 5 * 60 * 1000;   // 5 min – the site is updated a few times a day
    var CACHE_MAX = 40;
    var cache = new Map();

    function site() {
        var b = (typeof manifest !== 'undefined' && manifest && manifest.baseUrl) ? String(manifest.baseUrl) : DEFAULT_SITE;
        return b.replace(/\/+$/, '');
    }

    function headers(referer) {
        return {
            'User-Agent': UA,
            'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'Referer': referer || (site() + '/')
        };
    }

    // ------------------------------------------------------------------ http
    //
    // The plugin runs in three different hosts and they do NOT share one HTTP API:
    //   * SkyStream app  -> bridge globals  http_get / http_post
    //   * skystream-cli  -> the same bridge, but inside a Node vm context that has NO fetch
    //                       (calling fetch() there throws "ReferenceError: fetch is not defined")
    //   * browser / my harness -> fetch() (or axios)
    // Every request therefore goes through requestGet()/requestPost(), which pick the first
    // transport that actually exists. Never call fetch() directly anywhere else.

    function normaliseResponse(res) {
        if (res === null || res === undefined) return { status: 0, body: '', headers: {} };
        var status = res.status || res.statusCode || 0;
        var body = res.body !== undefined ? res.body : (res.data !== undefined ? res.data : '');
        if (typeof body !== 'string') {
            try { body = JSON.stringify(body); } catch (e) { body = String(body); }
        }
        return { status: status, body: body, headers: (res && res.headers) || {} };
    }

    /** one response header, whatever shape the host's header bag has (object, Map, list) */
    function headerOf(res, name) {
        var h = res && res.headers;
        if (!h) return '';
        var want = String(name).toLowerCase();
        try {
            if (typeof h.get === 'function') { var v = h.get(name); if (v) return String(v); }
            if (Array.isArray(h)) {
                for (var i = 0; i < h.length; i++) {
                    if (h[i] && String(h[i][0]).toLowerCase() === want) return String(h[i][1]);
                }
                return '';
            }
            for (var k in h) {
                if (Object.prototype.hasOwnProperty.call(h, k) && String(k).toLowerCase() === want) {
                    return Array.isArray(h[k]) ? String(h[k][0]) : String(h[k]);
                }
            }
        } catch (e) { /* a header bag we cannot read: treat as absent */ }
        return '';
    }

    async function requestGet(url, hdrs) {
        if (typeof http_get === 'function') {                       // app + CLI bridge
            return normaliseResponse(await http_get(url, hdrs));
        }
        if (typeof fetch === 'function') {                          // browser / node 18+ harness
            var r = await fetch(url, { headers: hdrs, redirect: 'follow' });
            return { status: r.status, body: await r.text() };
        }
        if (typeof axios !== 'undefined' && axios && axios.get) {    // last resort
            var a = await axios.get(url, {
                headers: hdrs,
                responseType: 'text',
                decompress: false,
                validateStatus: function () { return true; }
            });
            return normaliseResponse(a);
        }
        throw new Error('No HTTP transport available (http_get / fetch / axios are all missing)');
    }

    async function requestPost(url, hdrs, bodyString) {
        if (typeof http_post === 'function') {
            return normaliseResponse(await http_post(url, hdrs, bodyString));
        }
        if (typeof fetch === 'function') {
            var r = await fetch(url, { method: 'POST', headers: hdrs, body: bodyString, redirect: 'follow' });
            return { status: r.status, body: await r.text() };
        }
        if (typeof axios !== 'undefined' && axios && axios.post) {
            var a = await axios.post(url, bodyString, {
                headers: hdrs,
                validateStatus: function () { return true; }
            });
            return normaliseResponse(a);
        }
        throw new Error('No HTTP transport available (http_post / fetch / axios are all missing)');
    }

    function parseJson(text) {
        if (!text) return {};
        if (typeof text === 'object') return text;
        try { return JSON.parse(text); } catch (e) { return {}; }
    }

    async function fetchText(url, referer) {
        var key = 'T|' + url;
        var hit = cache.get(key);
        if (hit && Date.now() - hit.at < CACHE_TTL) return hit.v;

        // A WordPress 500 here is almost always a few seconds of origin trouble, so
        // give it ~5 s in four steps. The last two go out with a cache-buster: a bad
        // entry cached against the exact URL is the other way this fails.
        var waits = [0, 600, 1500, 3000];
        var res = null, status = 0;
        for (var t = 0; t < waits.length; t++) {
            if (waits[t]) await pause(waits[t]);
            var target = t >= 2 ? buster(url, t) : url;
            res = await requestGet(target, headers(referer));
            status = res.status || 200;
            if (status < 500 && status !== 429) break;
            // the body is the only thing that says WHOSE 500 this is: their WordPress,
            // their CDN, or a middlebox on the way. Worth one line in the log.
            trace('b' + BUILD + ' HTTP ' + status + ' on try ' + (t + 1) + ' of ' + waits.length +
                  (bodyHint(res) ? ' · ' + bodyHint(res) : ''));
        }
        // last resort: a different HTTP stack (the CLI bridge vs node's fetch)
        if (status >= 400 && typeof fetch === 'function') {
            try {
                var f = await fetch(url, { headers: headers(referer), redirect: 'follow' });
                if (f && f.status && f.status < 400) {
                    var text = await f.text();
                    if (text) { remember(key, text); return text; }
                }
                trace('b' + BUILD + ' fetch path said HTTP ' + (f && f.status));
            } catch (e) { trace('b' + BUILD + ' fetch path threw ' + shortMsg(e && e.message)); }
        }
        if (status >= 400) {
            throw new Error(status === 429 ? 'rate limited (429)'
                : 'HTTP ' + status + ' after ' + waits.length + ' tries');
        }
        if (!res.body) throw new Error('empty reply');

        remember(key, res.body);
        return res.body;
    }

    function remember(key, value) {
        if (cache.size > CACHE_MAX) cache.clear();
        cache.set(key, { at: Date.now(), v: value });
    }

    // ------------------------------------------------------------------ text utils

    var ENT = {
        amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
        hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', bull: '•'
    };

    function decode(s) {
        if (!s) return '';
        return String(s)
            .replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCharCode(parseInt(h, 16)); })
            .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(parseInt(d, 10)); })
            .replace(/&([a-z]+);/gi, function (m, n) { return ENT[n.toLowerCase()] !== undefined ? ENT[n.toLowerCase()] : m; });
    }

    function stripTags(s) {
        return decode(String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' '));
    }

    function tidy(s) {
        return String(s || '').replace(/\s+/g, ' ').trim();
    }

    /** resolve a relative URL against a base page, keeping that page's host */
    function absTo(base, u) {
        u = String(u || '').trim();
        if (!u) return '';
        if (/^https?:\/\//i.test(u)) return u;
        if (/^\/\//.test(u)) return 'https:' + u;
        var o = (/^https?:\/\/[^/]+/i.exec(base || '') || [''])[0];
        if (!o) return abs(u);
        return o + (u.charAt(0) === '/' ? u : '/' + u);
    }

    function abs(url) {
        if (!url) return '';
        url = decode(url).trim();
        if (/^https?:\/\//i.test(url)) return url;
        if (/^\/\//.test(url)) return 'https:' + url;
        if (url.charAt(0) === '/') return site() + url;
        return site() + '/' + url.replace(/^\.?\//, '');
    }

    var PLACEHOLDER = '/wp-content/themes/cinefreakv2/images/placeholder.jpg';

    function bigPoster(url) {
        if (!url) return '';
        var u = abs(url)
            // self-hosted posters are served from whichever mirror the post was made on
            // (cinefreak.net/.top/.app) – always point them at the active baseUrl instead
            .replace(/^https?:\/\/(www\.)?cinefreak\.[a-z]{2,4}\//i, site() + '/')
            .replace(/^(https?:)?\/\/(www\.)?media\.themoviedb\.org\/t\/p\//i, 'https://image.tmdb.org/t/p/');
        // "original" posters are several MB – a card/hero never needs more than w600
        return u.replace(/(image\.tmdb\.org\/t\/p\/)(original|w\d+(_and_h\d+_bestv2)?)\//i, '$1w600_and_h900_bestv2/');
    }

    /** some posts carry no TMDB/self-hosted poster – show the site's own placeholder instead of an empty box */
    function posterOr(url) {
        return bigPoster(url) || (site() + PLACEHOLDER);
    }

    /**
     * The site titles posts for Google, not for a TV screen:
     *   "Dune: Part Three (2026) Hindi HDTC 480p, 720p & 1080p | HEVC | Full Movie Download &
     *    Watch Online – GDrive | ESub | CineFreak"
     * -> "Dune: Part Three (2026) Hindi"
     * The dropped part still reaches the UI through the tags/description.
     */
    var TITLE_CUT = new RegExp(
        '\\s+\\((?:Season|S)\\s*\\d+' +
        '|\\s+(?:Season|S)\\s*\\d+' +
        '|\\s+\\[(?:All Episodes|New Episode Weekly|Daily New Episode)' +
        '|\\s+(?:Download|Watch Online)\\b' +
        '|\\s*[|]\\s*' +
        '|\\s+[–—-]\\s+(?:GDrive|CineFreak)' +
        '|\\s+\\[(?:Hindi|English|Bengali|Bangla|Tamil|Telugu|Malayalam|Kannada|Marathi|Punjabi|Urdu|Korean|' +
        'Japanese|Chinese|French|Dual Audio|Multi Audio)[^\\]]*\\]' +
        '|\\s+(?:480p|540p|576p|720p|1080p|1440p|2160p|4K)\\b' +
        '|\\s+(?:WEB-?DL|WEBRip|BluRay|BRRip|HDRip|HDTC|HDTS|CAMRip|DS4K|HEVC|HQ|PRE-?DVD)\\b',
        'i'
    );

    // keeps the two "Dune: Part Three (2026)" releases apart (Hindi vs English)
    var LANG_RE = new RegExp('\\b(Hindi Dubbed|Hindi Line|Hindi|Bangla Dubbed|Bangla|Bengali|Tamil|Telugu|' +
        'Malayalam|Kannada|Marathi|Punjabi|Urdu|English|Korean|Japanese|Chinese|French|Dual Audio|Multi Audio)\\b', 'i');

    // "… Bengali SonyLIV Original Web series", "… Hindi Amazon Prime Video Original Web series"
    var PLATFORM_TAIL = new RegExp(
        '\\s+(?:(?:Netflix|Amazon Prime Video|Amazon|Prime Video|Disney\\+ Hotstar|Disney\\+|JioHotstar|Hotstar|' +
        'SonyLIV|Sony|HBO Max|HBO|BBC One|BBC|Hulu|ZEE5|Zee|Hoichoi|Bongo BD|ALTBalaji|TVING|SBS|' +
        'NHK Educational TV|Tokyo MX|Mango TV|Apple TV\\+|MX Player|Aha|Star Plus|Star|Colors|MTV|Voot|' +
        'Sun NXT|JioCinema)\\s+)?' +
        'Original(?:\\s+(?:Web\\s*Series|Web|Series|Reality\\s*Show|TV\\s*Show|Show|Drama|Movie|Film|Content))?\\s*$',
        'i'
    );

    function displayTitle(raw) {
        var full = tidy(decode(raw)).replace(/\s*[|–-]\s*CineFreak\s*$/i, '');
        var lang = firstMatch(LANG_RE, full);

        var t = full;
        var m = TITLE_CUT.exec(t);
        if (m && m.index > 3) t = t.slice(0, m.index);
        t = tidy(t).replace(/[\s,|–-]+$/, '');

        // trailing "… Original Web series" / "… Web Series" noise
        t = tidy(t.replace(PLATFORM_TAIL, '').replace(/\s+Web\s*Series\s*$/i, '').replace(/\s+Original\s*$/i, ''));

        if (lang && !(new RegExp('\\b' + lang.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&') + '\\b', 'i')).test(t)) {
            t = t + ' ' + lang;
        }
        return t || tidy(raw);
    }

    /**
     * Page tags arrive as genres, a quality blob and sometimes the whole SEO title
     * ("Hindi Disney+ Hotstar Original Web series Season 20 [New Episode Weekly] Download
     * & Watch Online [WEB-DL] 480p | 720p | 1080p HEVC | GDrive | ESub – CineFreak").
     * Keep the short ones, drop the SEO noise, normalise "a | b" to "a · b".
     */
    function tidyTag(t) {
        t = tidy(String(t || ''))
            .replace(/\s*[|]\s*/g, ' · ')
            .replace(/[[\]{}()]/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .replace(/(\s*·\s*)+/g, ' · ')
            .replace(/^[\s,.;:–—-]+|[\s,.;:–—-]+$/g, '');
        if (!t || t.length > 60) return '';
        if (/download|watch online|gdrive|\besub\b|cinefreak|telegram|join\b/i.test(t)) return '';
        return t;
    }

    /** "Episode 103 NEW" -> "Episode 103" – the template renders its badge inside the label */
    function stripBadge(t) {
        return tidy(String(t || '')
            .replace(/\s+\b(?:NEW|HOT|FREE|ADDED|PREMIUM|LATEST)\b(?:\s+\b(?:NEW|HOT|FREE|ADDED)\b)*\s*$/gi, ''));
    }

    function tidyTags(list) {
        return dedupe(list.map(tidyTag).filter(Boolean));
    }

    function dedupe(list) {
        var out = [], seen = {};
        (list || []).forEach(function (x) {
            var k = String(x).toLowerCase();
            if (!x || seen[k]) return;
            seen[k] = 1;
            out.push(x);
        });
        return out;
    }

    function attr(attrs, name) {
        var m = new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i').exec(attrs);
        if (!m) m = new RegExp(name + "\\s*=\\s*'([^']*)'", 'i').exec(attrs);
        return m ? decode(m[1]) : '';
    }

    function hasClass(attrs, cls) {
        var c = attr(attrs, 'class');
        return new RegExp('(^|\\s)' + cls + '(\\s|$)').test(c);
    }

    function firstMatch(re, s) {
        var m = re.exec(s);
        return m ? m[1] : '';
    }

    /**
     * The page carries `href="#cfClickPlay"` — its own "click here and the player
     * starts" button. It is not a video, so it must never reach the player as a
     * source: that is the "Not a video / Unplayable" row in another disguise.
     */
    function isRealLink(url, pageUrl) {
        var u = String(url || '').trim();
        if (!u || u.charAt(0) === '#') return false;
        if (/cfClickPlay/i.test(u)) return false;
        var base = String(pageUrl || '').split('#')[0];
        if (base && u.split('#')[0] === base && u.indexOf('#') > -1) return false;
        return true;
    }

    function allMatches(re, s) {
        var out = [], m;
        re.lastIndex = 0;
        while ((m = re.exec(s))) out.push(m);
        return out;
    }

    // ------------------------------------------------------------------ cards

    var ANCHOR_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;

    /**
     * Parses every <a class="movie-card"> block of a listing page.
     * @returns {Array<{title:string,url:string,poster:string,type:string,tags:string[]}>}
     */
    function parseCards(html) {
        var items = [];
        var seen = {};
        var m;

        ANCHOR_RE.lastIndex = 0;
        while ((m = ANCHOR_RE.exec(html))) {
            var attrs = m[1], inner = m[2];
            if (!hasClass(attrs, 'movie-card')) continue;

            var href = attr(attrs, 'href');
            if (!href) continue;
            var url = abs(href);
            if (seen[url]) continue;

            var title = tidy(stripTags(firstMatch(/<h3[^>]*class="[^"]*movie-card-title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i, inner)));
            var poster = firstMatch(/<img[^>]+src="([^"]+)"/i, inner);
            if (!title) title = tidy(decode(attr(attrs, 'aria-label')).replace(/\s*details$/i, ''));
            if (!title) continue;

            var tags = dedupe(allMatches(/<span[^>]*class="[^"]*movie-card-format[^"]*"[^>]*>([\s\S]*?)<\/span>/gi, inner)
                .map(function (x) { return tidy(stripTags(x[1])); })
                .filter(Boolean));

            var season = tidy(stripTags(firstMatch(/<span[^>]*class="[^"]*cf-season[^"]*"[^>]*>([\s\S]*?)<\/span>/i, inner)));
            if (season) tags.push(season);

            // series cards carry nothing but an "S9" badge – the language is only in the
            // card's SEO title, and a bare "S9" makes a poor one-line description
            if (!tags.some(function (t) { return LANG_RE.test(t); })) {
                var lang = /dual audio|multi audio/i.test(title) ? 'Dual Audio' : firstMatch(LANG_RE, title);
                if (lang) tags.push(lang);
            }

            seen[url] = 1;
            items.push({
                title: displayTitle(title),
                rawTitle: title,
                url: url,
                poster: posterOr(poster),
                type: detectType(title, tags, inner),
                tags: dedupe(tags),
                trending: /trending-sharp|nf-b-hot/i.test(inner)
            });
        }
        return items;
    }

    function detectType(title, tags, innerHtml, url) {
        var hay = (tags || []).join(' ') + ' ' + title;

        // The slug is the site's own admission: /…-full-series-download/, /season-2/,
        // /…-web-series…. The rail has no type badge, so without this every series in
        // the Top 30 was drawn as a movie (b31).
        if (url) {
            if (/series|web-?series|\/season-?\d|season-\d/i.test(url)) return 'series';
            if (/full-movie|\/movie/i.test(url)) return 'movie';
        }

        // a "single drama" (Bangla natok / telefilm) is one video, not a season
        if (/\b(single drama|natok|tele-?film)\b/i.test(hay) && !/\bseason\s*\d+/i.test(title)) return 'movie';
        if (/web[\s-]?series/i.test(hay)) return 'series';
        if (/\bseason\s*\d+|\b(?:s\d{1,2})\b\s*\[|\ball episodes\b|\bnew episode weekly\b|\bdaily new episode\b|\bepisode\s*\d+\b/i.test(title)) return 'series';
        if (innerHtml && /class="[^"]*cf-season[^"]*"/.test(innerHtml)) return 'series';
        return 'movie';
    }

    function toItem(c) {
        return new MultimediaItem({
            title: c.title,
            url: c.url,
            posterUrl: c.poster,
            bannerUrl: c.poster,
            type: c.type,
            description: tidyTags(c.tags || []).join(' · '),
            headers: { 'Referer': site() + '/' }
        });
    }

    // ------------------------------------------------------------------ getHome

    /**
     * The site's own ranking: `<ol id="cftRail">` on the home page (10 cards) and on
     * /top-30/ (all 30). Each card carries a rank, a year and its quality chips —
     * far better metadata than the generic grids, and the only honest "trending"
     * the site publishes.
     */
    function parseTop30(html) {
        var start = html.indexOf('id="cftRail"');
        if (start < 0) return [];
        var end = html.indexOf('</ol>', start);
        var block = html.slice(start, end > start ? end : start + 40000);

        var out = [], re = /<a\b([^>]*class="[^"]*cft-c[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi, m;
        while ((m = re.exec(block))) {
            var href = abs(attr(m[1], 'href'));
            if (!href) continue;
            var inner = m[2];
            var title = tidy(stripTags(firstMatch(/<span class="cft-i">\s*<b>([\s\S]*?)<\/b>/, inner)));
            // "2026 · Season 20": the year leads, the season rides along
            var yearRaw = tidy(stripTags(firstMatch(/<span class="cft-y">([\s\S]*?)<\/span>/, inner)));
            var ym = /^(\d{4})/.exec(yearRaw);
            var year = ym ? ym[1] : '';
            var extra = yearRaw.replace(/^\d{4}\s*[·\-]?\s*/, '').trim();
            if (!title) continue;
            var poster = bigPoster(firstMatch(/<img[^>]*class="[^"]*cft-p[^"]*"[^>]*src="([^"]+)"/, inner) ||
                                   firstMatch(/<img[^>]+src="([^"]+)"/, inner));
            var chips = allMatches(/<em>([\s\S]*?)<\/em>/g, inner)
                .map(function (x) { return tidy(stripTags(x[1])); })
                .filter(function (x) { return !!x; });
            if (extra) chips.unshift(extra);
            var shown = year && title.indexOf('(' + year + ')') === -1 ? title + ' (' + year + ')' : title;
            out.push({
                title: displayTitle(shown) || shown,
                url: href,
                poster: posterOr(poster),
                tags: chips,
                type: detectType(shown, chips, inner, href),
                trending: true
            });
        }
        return out;
    }

    /**
     * /wp-json/cf/v1/recent — what changed in the last day: new episodes, finished
     * series, fresh uploads. Its links live on another mirror (cinefreak.net), so the
     * host is rewritten to the manifest's own base before it reaches the app.
     */
    function parseRecent(json, base) {
        var items = (json && json.items) || [];
        return items.map(function (it) {
            if (!it || !it.link || !it.title) return null;
            var url = String(it.link).replace(/^https?:\/\/[^/]+/i, site());
            var tags = [it.type === 'Series' ? 'WEB-Series' : 'Movies'];
            if (it.tag) tags.push(tidy(stripTags(it.tag)));
            if (it.sub) tidy(stripTags(it.sub)).split('·').forEach(function (t) { if (t) tags.push(tidy(t)); });
            return {
                title: displayTitle(it.title) || tidy(it.title),
                url: url,
                poster: posterOr(bigPoster(it.poster)),
                tags: tags,
                type: detectType(tidy(it.title), tags, '', url) === 'series' || it.type === 'Series'
                    ? 'series' : 'movie'
            };
        }).filter(function (x) { return !!x && x.url; });
    }

    async function getHome(cb) {
        try {
            var homeHtml = await fetchText(site() + '/');
            var all = parseCards(homeHtml);
            var home = {};

            // ranked "Top 30 This Month": the rail on the home page first (10 cards),
            // then the full /top-30/ page when it answers (b30)
            var top = parseTop30(homeHtml);
            try {
                var topPage = await fetchText(site() + '/top-30/');
                var full = parseTop30(topPage);
                if (full.length > top.length) top = full;
            } catch (e) { /* the rail alone is enough */ }
            if (!top.length) top = all.slice(0, 12);      // site redesign: keep a row
            home['Top 30 This Month'] = top.slice(0, 30).map(toItem);

            // what changed today, from the site's own feed
            try {
                var feed = parseJson((await requestGet(site() + '/wp-json/cf/v1/recent',
                    { 'User-Agent': UA, 'Accept': 'application/json' })).body);
                var fresh = parseRecent(feed);
                if (fresh.length) home['Last 24 hours'] = fresh.map(toItem);
            } catch (e) { /* the feed is a bonus row, not a requirement */ }

            home['Latest Releases'] = all.slice(0, 30).map(toItem);

            // extra rows: category pages, fetched in parallel and skipped when they fail
            var rows = await Promise.allSettled(HOME_ROWS.map(function (r) {
                return fetchText(site() + '/' + r[1] + '/');
            }));

            rows.forEach(function (res, i) {
                if (res.status !== 'fulfilled') return;
                var cards = parseCards(res.value).slice(0, 25);
                if (cards.length) home[HOME_ROWS[i][0]] = cards.map(toItem);
            });

            cb({ success: true, data: home });
        } catch (e) {
            cb({ success: false, errorCode: 'HOME_ERROR', message: errText('home', e) });
        }
    }

    // ------------------------------------------------------------------ search

    /**
     * The site's own search backend (Typesense proxied by /search-api.php).
     * A POST {st:1} returns a short-lived key that is sent as X-CF-ST; the key is
     * optional in practice, so the plugin works either way.
     */
    var tokenDead = false;      // set once /search-api.php stops returning a key

    async function searchApi(query, page) {
        var base = site() + '/search-api.php';
        var key = '';

        // The POST only mints the X-CF-ST key, and this origin answers {"k":""} — an empty
        // key that is then never sent. Keep asking while it hands out something, and stop
        // asking for the rest of the session once it does not: one less round trip to reset.
        try {
            if (!tokenDead) {
            var formHeaders = headers(site() + '/fast-search/');
            formHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
            formHeaders['Accept'] = 'application/json';
            formHeaders['X-Requested-With'] = 'XMLHttpRequest';

            var tok = await requestPost(base, formHeaders, 'st=1');
            key = parseJson(tok.body).k || '';
            if (!key) tokenDead = true;
            }
        } catch (e) { /* the key is optional – search works without it */ }

        var q = String(query);
        if (q.normalize) q = q.normalize('NFC');
        var url = base + '?q=' + encodeURIComponent(q) + '&pg=' + (page || 1);

        var h = headers(site() + '/fast-search/');
        h['Accept'] = 'application/json';
        if (key) h['X-CF-ST'] = key;

        // b32: this used to be ONE bare requestGet(). On the phone the bridge reports a
        // connection reset as `status 500` (see the getHome log: "HTTP 500 on try 1 of 4 ·
        // read ECONNRESET"), so a single dropped socket failed the whole search with
        // "HTTP 500 from the search API" — while the very same URL answers 200 here, even
        // for a misspelled query. fetchText() already carries the 4-step ladder, the
        // cache-buster on the later tries and the "other HTTP stack" fallback, so route
        // search through it instead of hand-rolling a second, weaker path.
        var body = '';
        try {
            body = await fetchText(url, site() + '/fast-search/');
        } catch (e) {
            // the ladder is spent; one plain try can still win if only the buster URLs were bad
            var last = await requestGet(url, h);
            body = (last && last.body) || '';
            if (!body) throw e;
        }

        var json = parseJson(body);

        if (json && json.renew && key) {          // key went stale – retry without it
            delete h['X-CF-ST'];
            var again = await requestGet(url + '&_r=1', h);
            json = parseJson((again && again.body) || '');
        }

        // A body that parses to no `results` array is not an empty result set, it is a
        // page we failed to understand — say so instead of reporting "nothing found".
        if (!json || !Array.isArray(json.results)) {
            var hint = (body && body.charAt(0) !== '{' && body.charAt(0) !== '[')
                ? ' (' + shortMsg(body) + ')' : '';
            throw new Error('the search API returned no results array' + hint);
        }
        return json;
    }

    async function search(query, cb) {
        try {
            query = tidy(query);
            if (!query) return cb({ success: true, data: [] });

            var json = await searchApi(query, 1);
            var results = (json.results || []).map(function (r) {
                var slug = String(r.l || '');
                try { slug = decodeURIComponent(slug); } catch (e) { }
                var rawTitle = tidy(decode(r.t));
                var cats = String(r.c || '').split(',').map(tidy).filter(Boolean);
                return new MultimediaItem({
                    title: displayTitle(rawTitle),
                    url: site() + '/' + encodeURIComponent(slug) + '/',
                    posterUrl: posterOr(r.i),
                    bannerUrl: posterOr(r.i),
                    type: detectType(rawTitle, cats.concat(r.q ? [r.q] : []), ''),
                    description: dedupe([r.q].concat(cats)).join(' · '),
                    headers: { 'Referer': site() + '/' }
                });
            });

            cb({ success: true, data: results });
        } catch (e) {
            cb({ success: false, errorCode: 'SEARCH_ERROR', message: errText('search', e) });
        }
    }

    // ------------------------------------------------------------------ detail page

    function parseInfoBlock(html) {
        var body = html;
        var out = {};

        out.imdb = parseFloat(firstMatch(/IMDb Rating:?\s*<\/b>\s*([\d.]+)\s*\/\s*10/i, body)) || undefined;
        out.runtimeText = tidy(stripTags(firstMatch(/Runtime:\s*<\/b>\s*([^<]*)</i, body)));
        out.year = parseInt(firstMatch(/Release Date:\s*<\/b>\s*[A-Za-z]+\s+\d{1,2},\s*(\d{4})/i, body), 10) || undefined;
        out.quality = tidy(stripTags(firstMatch(/Quality:\s*<\/b>\s*([^<]*)</i, body)));
        out.language = tidy(stripTags(firstMatch(/Language:\s*<\/b>\s*([^<]*)</i, body)));
        out.country = tidy(stripTags(firstMatch(/Country:\s*<\/b>\s*([^<]*)</i, body)));

        var genres = tidy(stripTags(firstMatch(/Genres:\s*<\/b>\s*([^<]*)</i, body)));
        if (genres) out.genres = genres.split(',').map(tidy).filter(Boolean);

        var mins = 0;
        var h = firstMatch(/(\d+)\s*Hours?/i, out.runtimeText);
        var mi = firstMatch(/(\d+)\s*Minutes?/i, out.runtimeText);
        if (h) mins += parseInt(h, 10) * 60;
        if (mi) mins += parseInt(mi, 10);
        if (mins) out.duration = mins;

        // plot: the paragraph right after "Plot Summary / Storyline"
        var plot = firstMatch(/Plot Summary[^<]*<\/span><\/h3>\s*<p>([\s\S]*?)<\/p>/i, body);
        if (!plot) plot = firstMatch(/Storyline[^<]*<\/span><\/h3>\s*<p>([\s\S]*?)<\/p>/i, body);
        if (plot) out.plot = tidy(stripTags(plot));

        return out;
    }

    function parseHeader(html) {
        var h1 = firstMatch(/<h1[^>]*class="[^"]*page-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i, html);
        var main = tidy(stripTags(firstMatch(/<span[^>]*class="[^"]*pt-main[^"]*"[^>]*>([\s\S]*?)<\/span>/i, h1 || html)));
        var sub = tidy(stripTags(firstMatch(/<span[^>]*class="[^"]*pt-sub[^"]*"[^>]*>([\s\S]*?)<\/span>/i, h1 || html)));

        // older posts (pre-2025 template) have a plain <h1 class="page-title">:
        // "Mouse 2021 (Season 1) WEB-DL {Korean} K-Drama Download | Direct Download"
        if (!main) {
            var raw = tidy(stripTags(h1));
            if (!raw) {
                raw = tidy(decode(firstMatch(/<meta[^>]*property="og:title"[^>]*content="([^"]*)"/i, html)))
                    .replace(/\s*\|\s*CINEFREAK\s*$/i, '');
            }
            main = displayTitle(raw);
        }

        var year = parseInt(firstMatch(/\((\d{4})\)/, main), 10);
        if (!year) {                       // "Mouse 2021" has no brackets around the year
            var plain = parseInt(firstMatch(/\b(19\d{2}|20[0-2]\d)\b/, main), 10);
            if (!isNaN(plain)) year = plain;
        }
        var cleanTitle = tidy(main.replace(/\s*\(\d{4}\)\s*$/, '')) || main;

        var poster = firstMatch(/<div[^>]*class="[^"]*poster-image[^"]*"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/i, html);
        if (!poster) poster = firstMatch(/<img[^>]*class="[^"]*wp-post-image[^"]*"[^>]*src="([^"]+)"/i, html);
        if (!poster) poster = firstMatch(/<meta[^>]*property="og:image"[^>]*content="([^"]+)"/i, html);
        if (poster && /admin-ajax\.php/i.test(poster)) poster = '';

        var banner = firstMatch(/class="[^"]*cf-click-play[^"]*"[^>]*background-image:\s*url\(['"]?([^'")]+)/i, html);
        if (!banner) banner = firstMatch(/class="[^"]*cft-start[^"]*"[^>]*background-image:\s*url\(['"]?([^'")]+)/i, html);

        var trailer = firstMatch(/data-yt="([^"]+)"/i, html);

        var tags = allMatches(/<span[^>]*class="[^"]*badge[^"]*"[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>\s*<\/span>/gi, html)
            .map(function (x) { return tidy(stripTags(x[1])); })
            .filter(Boolean);

        var descr = tidy(decode(firstMatch(/<meta[^>]*property="og:description"[^>]*content="([^"]*)"/i, html)));

        return {
            title: cleanTitle,
            sub: sub,
            year: year,
            poster: poster ? bigPoster(poster) : '',
            banner: banner ? abs(banner).replace(/(image\.tmdb\.org\/t\/p\/)(original|w\d+(_and_h\d+_bestv2)?)\//, '$1w1280/') : '',
            trailer: trailer,
            tags: tags,
            description: descr
        };
    }

    /** "You May Also Like" block at the bottom of every detail page. */
    /**
     * The page has two different things that look like recommendations:
     *
     *   * "Related on CineFreak" — other seasons/versions, same creator, same cast.
     *     Genuinely about this title, but plain <li><a> links with no poster.
     *   * a generic card grid ("You May Also Like") — posters included, but it is
     *     the site's latest posts: a Bengali serial shows up under Money Heist.
     *
     * So: take the related section as the authority on WHAT is related, then read
     * posters from the grid for those addresses. Anything in the grid that the
     * related section did not name is dropped.
     */
    /** "series" or "movie" from what the link says — never left undefined */
    function recType(url, title) {
        var s = (url || '') + ' ' + (title || '');
        return /full-series|web-series|\bseason\b|series|episode|k-?drama/i.test(s) ? 'series' : 'movie';
    }

    // artwork and status for related links — one fetch per page, cached, so the
    // recommendation row costs nothing after the first look at a title.
    var recCache = new Map();
    async function recMeta(url) {
        if (recCache.has(url)) return recCache.get(url);
        var out = { poster: '', status: '' };
        try {
            var res = await http_get(url, { 'User-Agent': UA, 'Accept': 'text/html', 'Referer': site() + '/' });
            if (res && res.status >= 200 && res.status < 300) {
                var h = String(res.body || '');
                out.poster = firstMatch(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i, h)
                          || firstMatch(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i, h)
                          || firstMatch(/<img[^>]+class=["'][^"']*wp-post-image[^"']*["'][^>]+src=["']([^"']+)/i, h)
                          || '';
                // the tile's own page says it: "[All Episodes]" → completed, a NEW
                // badge or "New Episode Weekly" → ongoing. No inventing.
                out.status = pageStatus(h, firstMatch(/<span[^>]*class="[^"]*pt-sub[^"]*"[^>]*>([\s\S]*?)<\/span>/i, h)) || '';
            }
        } catch (e) { /* a dead tile is not worth failing the page for */ }
        recCache.set(url, out);
        return out;
    }

    async function parseRecommendations(html, selfUrl) {
        var relate = html.search(/Related on CineFreak/i);
        var allowed = {};
        var order = [];
        if (relate > -1) {
            var sec = html.slice(relate, relate + 30000);
            var cut = sec.indexOf('</section>');
            if (cut > 0) sec = sec.slice(0, cut);
            allMatches(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, sec).forEach(function (m) {
                var url = abs(decode(m[1]));
                var title = tidy(stripTags(m[2]));
                if (!url || !title || url === selfUrl) return;
                if (allowed[url]) return;
                allowed[url] = title;
                order.push(url);
            });
        }

        var grid = [];
        var i = html.search(/You May Also Like/i);
        if (i > -1) {
            var slice = html.slice(i, i + 40000);
            var end = slice.indexOf('</main>');
            if (end > 0) slice = slice.slice(0, end);
            grid = parseCards(slice);
        }

        var byUrl = {};
        grid.forEach(function (c) { byUrl[c.url] = c; });

        var picked = order.length
            ? order.filter(function (u) { return u !== selfUrl; })
            : grid.map(function (c) { return c.url; }).filter(function (u) { return u !== selfUrl; });

        var top = picked.slice(0, 8);

        // Half of these links are cast/creator picks the grid never shows, so their
        // row arrives blank; and the grid card carries a season badge but no status,
        // which left every tile "ongoing" even for a 2017 show that is long finished.
        // One cached fetch per page answers both. Whatever has arrived in 4 s is
        // used: a slow tile is better than a slow page.
        var meta = {};
        if (top.length && typeof http_get === 'function') {
            await Promise.race([
                Promise.all(top.map(async function (u) {
                    try { meta[u] = await recMeta(u); } catch (e) { meta[u] = { poster: '', status: '' }; }
                })),
                pause(4000)
            ]);
        }

        return top.map(function (url) {
            var m = meta[url] || { poster: '', status: '' };
            var card = byUrl[url];
            var title = card ? card.title : (allowed[url] || '');
            var art = (card && card.poster) || m.poster || '';
            var it = new MultimediaItem({
                title: title,
                url: url,
                posterUrl: art || undefined,
                bannerUrl: art || undefined,
                type: card ? (card.type || recType(url, title)) : recType(url, title),
                // a page that states nothing is a finished download page, not a live show
                status: m.status || (card && card.status) || 'completed',
                description: card ? tidyTags(card.tags || []).join(' · ') : undefined,
                headers: { 'Referer': site() + '/' }
            });
            return it;
        }).filter(function (it) { return it && it.url && it.title; });
    }

    function isSeriesPage(html, href) {
        if (/id="cfSeries"/.test(html)) return true;
        if (/"type"\s*:\s*"series"/i.test(html)) return true;
        if (href && /-\d{4}-(season-\d+|.*full-series)/i.test(href)) return true;

        var title = firstMatch(/<h1[^>]*class="[^"]*page-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i, html);
        if (!title) title = firstMatch(/<meta[^>]*property="og:title"[^>]*content="([^"]*)"/i, html);
        title = stripTags(title);

        if (/\b(?:web[\s-]?series|k-?drama|season\s*\d+|all episodes|episode\s*\d+)\b/i.test(title) &&
            !/\bfull movie\b/i.test(title)) return true;
        return false;
    }

    /**
     * All anchors inside a page slice that carry a given class.
     * Decoy anchors are skipped: every real link block on CineFreak is duplicated once
     * inside <div class="c52ab8e" aria-hidden="true"> (ad cloaking) and those copies
     * carry tabindex="-1" plus different tokens than the buttons the user sees.
     */
    function anchorsWithClass(html, cls) {
        var out = [], m;
        ANCHOR_RE.lastIndex = 0;
        while ((m = ANCHOR_RE.exec(html))) {
            if (!hasClass(m[1], cls)) continue;
            if (/tabindex\s*=\s*["']-1["']/i.test(m[1])) continue;
            if (/aria-hidden\s*=\s*["']true["']/i.test(m[1])) continue;

            var href = attr(m[1], 'href');
            if (href) out.push({ href: abs(href), attrs: m[1], inner: m[2], index: m.index });
        }
        return out;
    }

    function qualityFrom(text) {
        var q = firstMatch(/\b(480p|540p|576p|720p|1080p|1440p|2160p|4K)\b/i, text);
        var size = firstMatch(/([\d.]+\s*(?:GB|MB))/i, text);
        if (q && size) return q + ' · ' + size.replace(/\s+/g, ' ');
        if (q) return q;
        if (size) return size.replace(/\s+/g, ' ');
        return '';
    }

    /** Movie page: "<h4 class=movie-title>quality block</h4> + a.dlbtn-download / a.dlbtn-watch" */
    function movieLinks(html) {
        var links = [];
        var seen = {};
        var cuts = [];
        var re = /<h4[^>]*class="[^"]*movie-title[^"]*"[^>]*>/gi, m;

        while ((m = re.exec(html))) cuts.push({ at: m.index, end: m.index + m[0].length });

        var segments = cuts.map(function (c, i) {
            return {
                label: tidy(stripTags(html.slice(c.end, html.indexOf('</h4>', c.end) > -1 ? html.indexOf('</h4>', c.end) : c.end))),
                block: html.slice(c.at, i + 1 < cuts.length ? cuts[i + 1].at : Math.min(html.length, c.at + 4000))
            };
        });

        // No h4 blocks: old pages wrap the movie links in download-links-div containers.
        // Never fall back to the whole document – on a series page that would scoop up
        // every episode's own buttons (#cfSeries holds 100+ of them) as "movie" links.
        if (!segments.length) {
            var divs = allMatches(/<div[^>]*class="[^"]*download-links-div[^"]*"[^>]*>/gi, html);
            segments = divs.map(function (d, i) {
                var from = d.index;
                var to = i + 1 < divs.length ? divs[i + 1].index
                    : Math.min(html.length, from + 8000);
                var block = html.slice(from, to);
                return { label: tidy(stripTags(firstMatch(/<h[34][^>]*>([\s\S]*?)<\/h[34]>/i, block))), block: block };
            });
        }

        // still nothing: use the page minus the episode timeline
        if (!segments.length) {
            var sIdx = html.indexOf('id="cfSeries"');
            var trimmed = html;
            if (sIdx > -1) {
                var eIdx = html.indexOf('</section>', sIdx);
                trimmed = html.slice(0, sIdx) + (eIdx > sIdx ? html.slice(eIdx) : '');
            }
            segments = [{ label: '', block: trimmed }];
        }

        segments.forEach(function (seg) {
            var q = qualityFrom(seg.label);
            if (!wantedQuality(q)) return;                 // 480p / 4K blocks: not listed
            anchorsWithClass(seg.block, 'dlbtn-watch').forEach(function (a) {
                var label = q ? 'Watch Online · ' + q : 'Watch Online';
                push(links, seen, a.href, label, 'watch');
            });
            anchorsWithClass(seg.block, 'dlbtn-download').forEach(function (a) {
                var label = q ? 'Download · ' + q : 'Download';
                push(links, seen, a.href, label, 'download');
            });
        });

        return links;
    }

    function push(list, seen, url, label, kind) {
        if (!url || seen[url]) return;
        if (!/^https?:\/\//i.test(url)) return;
        seen[url] = 1;
        list.push({ url: url, label: label, kind: kind });
    }

    /**
     * Series page: <section id="cfSeries"> holds one row per episode.
     *  - <div class="cft-grp" data-s="05">  opens a season group
     *  - <div class="cft-it" data-k="es05e01"> a single episode (a.cfs-watch + a.cfs-dl per quality)
     *  - <div class="cft-pack" data-k="ps05e01-08"> a "combo pack" = several episodes in one file,
     *    skipped here so it does not show up as a fake episode.
     */
    function parseEpisodes(html, pageUrl) {
        var start = html.indexOf('id="cfSeries"');
        if (start < 0) return [];

        var stop = html.indexOf('<p class="cfs-help"', start);
        if (stop < 0) stop = html.indexOf('</section>', start);
        var section = html.slice(start, stop > start ? stop : html.length);

        var marks = allMatches(/<div class="(cft-grp|cft-it|cft-pack)[^"]*"([^>]*)>/g, section);
        var episodes = [];
        var seen = {};
        var season = 1;

        for (var i = 0; i < marks.length; i++) {
            var m = marks[i];
            var kind = m[1];
            var attrs = m[2];

            if (kind === 'cft-grp') {
                var gs = parseInt(attr(attrs, 'data-s'), 10);
                if (!isNaN(gs)) season = gs;
                continue;
            }
            if (kind !== 'cft-it') continue;            // combo packs are not episodes

            var end = (i + 1 < marks.length) ? marks[i + 1].index : section.length;
            var chunk = section.slice(m.index + m[0].length, end);

            var key = attr(attrs, 'data-k');
            var epLabel = stripBadge(tidy(stripTags(firstMatch(/<div class="cft-info">\s*<b>([\s\S]*?)<\/b>/, chunk))));
            var epName = stripBadge(tidy(stripTags(firstMatch(/class="[^"]*cft-epn[^"]*"[^>]*>([\s\S]*?)<\/span>/, chunk))));
            if (!epLabel && !key) continue;

            var rowSeason = parseInt(firstMatch(/cft-date[^>]*>\s*<b>\s*(?:Season\s*)?(\d+)/i, chunk), 10);
            var rawNum = parseInt(firstMatch(/(\d+)/, epLabel), 10);
            var epNum = isNaN(rawNum) ? (episodes.length + 1) : rawNum;
            var id = key || ('s' + season + 'e' + epNum);

            var watchAnchor = anchorsWithClass(chunk, 'cfs-watch')[0];
            var watch = (watchAnchor && isRealLink(watchAnchor.href, pageUrl) &&
                         wantedQuality(stripTags(firstMatch(/<b>([\s\S]*?)<\/b>/, watchAnchor.inner)) ||
                                       watchAnchor.inner)) ? watchAnchor : null;
            var downloads = anchorsWithClass(chunk, 'cfs-dl')
                .filter(function (a) { return isRealLink(a.href, pageUrl); })
                .map(function (a) {
                    var q = tidy(stripTags(firstMatch(/<b>([\s\S]*?)<\/b>/, a.inner)));
                    return { url: a.href, label: q ? 'Download · ' + q : 'Download', kind: 'download' };
                })
                .filter(function (d) { return wantedQuality(d.label); });

            var streams = [];
            if (watch) streams.push({ url: watch.href, label: 'Watch Online', kind: 'watch' });
            downloads.forEach(function (d) { streams.push(d); });

            // "Episodes 01-04" is ONE file, and the page says so in as many words:
            // the section is titled "Combo Pack · several episodes in one file" and the
            // row's own meta reads "4 episodes in one file". b33: this used to be split
            // into four rows carrying the same three links, so tapping "Episode 03"
            // played a file that starts at Episode 01 — nine rows for a season the site
            // publishes as two. One row per pack, and the label admits it is a pack.
            var range = /(\d{1,3})\s*[-\u2013]\s*(\d{1,3})\s*$/i.exec(epLabel || '') ||
                        /e(\d{1,3})\s*-\s*(\d{1,3})$/i.exec(key || '');
            var pad = function (n) { return n < 10 ? '0' + n : String(n); };
            var from = range ? parseInt(range[1], 10) : epNum;
            var to = range ? parseInt(range[2], 10) : epNum;
            var epSeason = isNaN(rowSeason) ? season : rowSeason;

            var rowKey = id;
            if (seen[rowKey]) continue;
            seen[rowKey] = 1;
            var rowName = (to > from)
                ? ('Episodes ' + pad(from) + '-' + pad(to) + ' · one file')
                : (epLabel || ('Episode ' + epNum));
            episodes.push({
                id: id,
                key: rowKey,
                season: epSeason,
                episode: from,
                name: epName ? rowName + ' · ' + epName : rowName,
                streams: streams
            });
        }

        episodes.sort(function (a, b) { return a.season - b.season || a.episode - b.episode; });

        // rows without a single usable link (decoy-only / not uploaded yet) are not playable
        var playable = episodes.filter(function (e) { return e.streams.length > 0; });
        return playable.length ? playable : episodes;
    }

    function streamResults(links, referer) {
        var seen = {};
        return (links || []).filter(function (l) {
            if (!l.url || seen[l.url] || !isRealLink(l.url)) return false;
            seen[l.url] = 1;
            return true;
        }).map(function (l) {
            return new StreamResult({
                url: l.url,
                source: l.label,
                headers: { 'Referer': referer || (site() + '/'), 'User-Agent': UA }
            });
        });
    }

    function episodeUrl(pageUrl, id) {
        return pageUrl + (pageUrl.indexOf('?') > -1 ? '&' : '?') + 'cfep=' + encodeURIComponent(id);
    }

    function episodeIdFromUrl(url) {
        var m = /[?&]cfep=([^&#]+)/.exec(url || '');
        return m ? decodeURIComponent(m[1]) : '';
    }

    function pageStatus(html, hint) {
        // explicit badge/class, looked up inside class="" only – the raw page is full of CSS
        var cls = firstMatch(/class="[^"]*\bstatus-(completed|ongoing|upcoming)\b[^"]*"/i, html);
        if (cls) return cls.toLowerCase();

        var words = tidy(stripTags(hint || '') + ' ' +
            stripTags(firstMatch(/<span[^>]*class="[^"]*pt-sub[^"]*"[^>]*>([\s\S]*?)<\/span>/i, html)));

        // "… Season 20 [New Episode Weekly] …" / "… [Daily New Episode] …" → still airing
        if (/new episode weekly|daily new episode|new episodes? every|ongoing|airing|returning series/i.test(words)) {
            return 'ongoing';
        }
        // the template paints a NEW badge on the newest episode of a running show
        if (/class="[^"]*cfs-new[^"]*"/i.test(html)) return 'ongoing';
        if (/all episodes|\bcompleted\b|\bcomplete\b|season finale|series finale/i.test(words)) return 'completed';
        return undefined;
    }

    function cleanPageUrl(url) {
        return String(url || '').replace(/([?&])cfep=[^&#]*&?/, '$1').replace(/[?&]$/, '');
    }

    // ------------------------------------------------------------------ load

    async function load(url, cb) {
        var step = 'page';
        try {
            var pageUrl = cleanPageUrl(url);
            trace('b' + BUILD + ' load ' + pageUrl);

            // A page that cannot be fetched is not a reason to fail the whole
            // item: the title page still opens, and loadStreams gets its own
            // attempt when Play is pressed.
            var html = '', pageError = '';
            try {
                html = await fetchText(pageUrl);
            } catch (e) {
                pageError = shortMsg((e && e.message) || String(e));
                trace('b' + BUILD + ' load page: ' + pageError);
            }

            step = 'header';
            var head = html ? parseHeader(html) : {};
            step = 'info';
            var info = html ? parseInfoBlock(html) : {};
            step = 'series';
            var series = html ? isSeriesPage(html, pageUrl) : false;

            step = 'tags';
            var description = info.plot || head.description || '';
            var tags = [];
            if (info.genres) tags = tags.concat(info.genres);
            (head.tags || []).forEach(function (t) { if (tags.indexOf(t) === -1) tags.push(t); });
            if (info.quality) tags.push(info.quality);
            if (info.language) tags.push(info.language);

            step = 'title';
            // "Bigg Boss" -> "Bigg Boss (2026)" unless the year is already in the title
            var year = head.year || info.year;
            var title = head.title || head.sub || '';
            if (year && title && !new RegExp('\\b' + year + '\\b').test(title)) title += ' (' + year + ')';
            // nothing readable on the page (blocked, challenged, gone) -> name it
            // from the URL rather than throwing before anything is shown
            if (!title) title = slugTitle(pageUrl);

            // which bundle is running — the whole point of a build marker is that a
            // screenshot answers it. Kept to "b18" so it reads as a version, not debug
            // text; the captcha-capability half moves to the JS log (see hasCaptcha).
            var diagTags = ['b' + BUILD];
            if (pageError) diagTags.push('Page: ' + pageError);
            // a headless CLI also has solveCaptcha (a mock), so this can only say
            // whether the API exists — whether it is real is said when a token arrives
            trace('b' + BUILD + ' captcha=' + (typeof solveCaptcha === 'function' ? 'api present' : 'none'));

            var item = {
                title: title,
                url: pageUrl,
                posterUrl: head.poster,
                bannerUrl: head.banner || head.poster,
                type: series ? 'series' : 'movie',
                description: description || head.sub,
                year: year,
                score: info.imdb,
                duration: info.duration,
                status: pageStatus(html, head.sub) || (series ? 'ongoing' : 'completed'),
                contentRating: /class="[^"]*\bcf-age\b/i.test(html) ? '18+' : undefined,
                isAdult: false,
                // Diagnostics first, and never through tidyTags: it drops any tag
                // that mentions the site, and every page-error string does.
                tags: diagTags.concat(tidyTags(tags)).slice(0, 10),
                // NB: playbackPolicy is display-only in SkyStream (it prints a
                // badge next to the rating and hides it for "none"). It does
                // NOT gate Playback – so it is left at the default.
                headers: { 'Referer': site() + '/' }
            };

            // "Dubbed" / "Subbed" for this post, used by every episode below.
            var dub = /dubb?ed|dual audio/i.test(head.sub + ' ' + tags.join(' ')) ? 'dub'
                : (/(?:e?sub|subtitl)/i.test(head.sub + ' ' + tags.join(' ')) ? 'sub' : undefined);

            if (head.trailer) {
                item.trailers = [new Trailer({
                    name: 'Official Trailer',
                    url: 'https://www.youtube.com/watch?v=' + head.trailer
                })];
            }

            if (series) {
                var eps = parseEpisodes(html, pageUrl);

                // legacy posts sell a whole season as ONE file ("Mouse 2021 (Season 1) HD 720p"),
                // there are no per-episode rows – expose it as a single episode
                if (!eps.length) {
                    var pack = movieLinks(html);
                    if (pack.length) {
                        eps = [{
                            id: 'pack',
                            season: 1,
                            episode: 1,
                            name: 'Full Season',
                            streams: pack
                        }];
                    }
                }
                item.episodes = eps.map(function (e) {
                    return new Episode({
                        name: e.name,
                        url: episodeUrl(pageUrl, e.id),
                        season: e.season,
                        episode: e.episode,
                        posterUrl: head.poster,
                        headers: { 'Referer': site() + '/' },
                        dubStatus: dub,
                        streams: streamResults(e.streams, pageUrl)
                    });
                });
                item.streams = item.episodes.length ? [] : streamResults(movieLinks(html), pageUrl);
            } else {
                // SkyStream only enables the Play button when the loaded item
                // carries at least one episode: DetailsActionButtons wires
                // onPressed to `details.episodes!.isNotEmpty` (a movie with an
                // empty episodes[] gets a dead, greyed-out Play). So a movie
                // ships ONE episode – the movie itself – pointing at its own
                // page, with the links hung on it. isMovie stays true, so the
                // app hides the episode list and Download keeps working.
                var movieStreams = streamResults(movieLinks(html), pageUrl);
                item.streams = movieStreams;
                item.episodes = [new Episode({
                    name: title || 'Full Movie',
                    url: pageUrl,
                    season: 1,
                    episode: 1,
                    posterUrl: head.poster,
                    headers: { 'Referer': site() + '/' },
                    dubStatus: dub,
                    streams: movieStreams
                })];
            }

            step = 'recommendations';
            if (!item.title) throw new Error('no title and no usable slug for ' + pageUrl);

            var recs = await parseRecommendations(html, pageUrl);
            if (recs.length) item.recommendations = recs;

            cb({ success: true, data: new MultimediaItem(item) });
        } catch (e) {
            trace('b' + BUILD + ' load failed ' + errText(step, e));
            cb({ success: false, errorCode: 'LOAD_ERROR', message: errText(step, e) });
        }
    }

    // ------------------------------------------------------- real playback (§11)
    //
    // The HTML never carries a file link. Pressing Play makes the page POST to
    // /wp-json/cf/v1/pl/<key>; without a Cloudflare Turnstile token that endpoint
    // answers 401 {"need":"ts"}, with one it returns {state:"ready", url:"https://
    // hub.vidzer.me/player/<ticket>"} (or streambox.one/e/<id>) — a WEB PLAYER page,
    // which is why handing those addresses to SkyStream showed "Not a video /
    // Unplayable" for every row.
    //
    // SkyStream hands plugins the token: solveCaptcha(siteKey, url) runs the
    // challenge in the app's own hidden page (asking the person only when Cloudflare
    // demands a click). With the token we get the player address, read the real
    // media URL out of that page, and check it with a ranged GET before offering it.
    // Nothing here runs in `skystream test` — a headless CLI has no solveCaptcha —
    // so the CLI keeps seeing the fallback list from §10.

    var TS_TTL = 2.5 * 60 * 60 * 1000;    // the site's own window: one check per 2.5–3 h
    var tsTokens = {};                    // site key -> { token, until }
    var playCache = new Map();            // "page|ep" -> { at, streams }
    var PLAY_TTL = 20 * 60 * 1000;        // a ticket is short-lived; ask again after 20 min

    function findPlayKey(html) {
        var m = /cf\\?\/v1\\?\/pl\\?\/([A-Za-z0-9_\-]{16,})/.exec(html || '');
        return m ? m[1] : '';
    }

    function findTsKey(html) {
        var m = /TS_SITE_KEY\s*=\s*["'](0x4[0-9A-Za-z_\-]+)["']/.exec(html || '')
            || /data-sitekey=["'](0x4[0-9A-Za-z_\-]+)["']/.exec(html || '')
            || /sitekey\s*:\s*["'](0x4[0-9A-Za-z_\-]+)["']/.exec(html || '');
        return m ? m[1] : '';
    }

    /** the post's own episode table: {type:"movie",sources:"m"} or {seasons:[{season_name,episodes:[{ep_num,sources}]}]} */
    function pageDataset(html) {
        var i = String(html || '').indexOf('const dataset');
        if (i < 0) return null;
        var s = html.slice(i), a = s.indexOf('{');
        if (a < 0) return null;
        var depth = 0, inStr = false, esc = false;
        for (var k = a; k < s.length; k++) {
            var c = s.charAt(k);
            if (inStr) {
                if (esc) esc = false;
                else if (c === '\\') esc = true;
                else if (c === '"') inStr = false;
                continue;
            }
            if (c === '"') { inStr = true; continue; }
            if (c === '{') depth++;
            else if (c === '}' && --depth === 0) {
                try { return JSON.parse(s.slice(a, k + 1)); } catch (e) { return null; }
            }
        }
        return null;
    }

    function seasonNumber(name) {
        var m = /(\d+)/.exec(String(name || ''));
        return m ? parseInt(m[1], 10) : 0;
    }

    /** "m" for a movie, else the site's own "e<seasonIndex>_<episodeIndex>" for this ?cfep= id */
    function playEp(html, epId) {
        var ds = pageDataset(html);
        if (!ds) return '';
        if (ds.type === 'movie') return ds.sources || 'm';
        var m = /s(\d+)e(\d+)/i.exec(epId || '');
        if (!m) return '';
        var wantSeason = parseInt(m[1], 10), wantEp = parseInt(m[2], 10);
        var seasons = ds.seasons || [];
        for (var i = 0; i < seasons.length; i++) {
            if (seasonNumber(seasons[i].season_name) !== wantSeason) continue;
            var eps = seasons[i].episodes || [];
            for (var j = 0; j < eps.length; j++) {
                if (parseInt(eps[j].ep_num, 10) === wantEp) return eps[j].sources || '';
            }
        }
        return '';
    }

    var mockSeen = false;
    var solveCount = 0;          // challenges the viewer actually had to answer

    async function captchaToken(siteKey, pageUrl, fresh) {
        if (!siteKey || typeof solveCaptcha !== 'function') return '';
        // A Turnstile token is minted for one page and spent by one request.
        // Caching by site key alone made the second file page on a title reuse
        // the first page's token, which the host answers with "This link has
        // expired" — the exact message that looked like an unlock failure.
        var cacheKey = siteKey + '|' + String(pageUrl || '');
        var hit = tsTokens[cacheKey];
        if (!fresh && hit && Date.now() < hit.until) return hit.token;
        var token;
        try { token = await solveCaptcha(siteKey, pageUrl); } catch (e) { return ''; }
        if (!token || typeof token !== 'string') return '';
        solveCount++;
        // `skystream test` also exposes solveCaptcha — a mock that returns a fixed
        // string. Every failure after that point is the mock's, not the plugin's,
        // and reporting it as an app result wasted a round. Name it once.
        if (/^mock[-_ ]?captcha/i.test(token) && !mockSeen) {
            mockSeen = true;
            trace('b' + BUILD + ' captcha=CLI mock (' + token.slice(0, 24) + ') — the file host ' +
                  'and the play API reject it by design; only the app can prove those');
        }
        tsTokens[cacheKey] = { token: token, until: Date.now() + TS_TTL };
        return token;
    }

    async function playApiCall(api, ep, ts) {
        var body = 'op=play&ep=' + encodeURIComponent(ep) + (ts ? '&ts=' + encodeURIComponent(ts) : '');
        var res = await requestPost(api, {
            'User-Agent': UA,
            'Accept': 'application/json, text/plain, */*',
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
            'Origin': site(),
            'Referer': site() + '/'
        }, body);
        return { status: res.status, json: parseJson(res.body) };
    }

    function unescapeUrl(u) {
        return String(u || '')
            .replace(/\\u0026/gi, '&').replace(/\\u003d/gi, '=').replace(/\\u002f/gi, '/')
            .replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/\\/g, '');
    }

    var MEDIA_RE = /(\/\/[^\s"'<>\\)]+?\.(?:m3u8|mp4|mkv|m4v|webm|mpd)(?:\?[^\s"'<>\\)]*)?)/i;

    /** the media URL inside a player page (named field first, then any *.m3u8 / *.mp4) */
    function pickMedia(text) {
        var t = unescapeUrl(text);
        if (!t) return '';
        var named = /(?:file|src|source|url|hls|link|playlist)\s*[:=]\s*["']([^"']+)["']/gi, m;
        while ((m = named.exec(t))) {
            var v = unescapeUrl(m[1]);
            if (/\.(m3u8|mp4|mkv|m4v|webm|mpd)(\?|$)/i.test(v)) {
                return v.indexOf('//') === 0 ? 'https:' + v : v;
            }
        }
        var any = MEDIA_RE.exec(t);
        if (any) return any[1].indexOf('//') === 0 ? 'https:' + any[1] : any[1];
        // instant links: a long opaque token on a CDN or a Worker IS the file
        var instant = /https?:\/\/(?:cdn\.vidzer\.me|[a-z0-9.-]+\.workers\.dev)\/[A-Za-z0-9_\-]{100,}/i.exec(t);
        if (instant) return instant[0];
        return '';
    }

    /** total bytes a 206 answer reports, or 0 when the host does not tell us */
    function sizeFrom(res) {
        var cr = headerOf(res, 'content-range');
        var m = cr && /\/(\d+)\s*$/.exec(cr);
        if (m) return parseInt(m[1], 10);
        var cl = headerOf(res, 'content-length');
        return cl && /^\d+$/.test(cl) ? parseInt(cl, 10) : 0;
    }

    /**
     * Does this address really answer like a video? Returns { headers, size } for the
     * header set that worked, else null. Redirectors (cinecloud's server buttons 307
     * to the file) are followed by the transport, so this sees the final answer.
     */
    var lastProbe = null;       // the last response that did not answer like a video (b34)
    // b36: the r2 "bucket cannot be viewed" sentence sits at byte ~1 470, behind a <style>
    // block, so a 400-byte window never saw it and b34's placeholder branch never fired on
    // the phone. Keep enough body to reach it, and read it with the markup stripped.
    var PROBE_KEEP = 8000;

    async function probeMedia(url, referer) {
        var tries = [
            { 'User-Agent': UA, 'Accept': '*/*', 'Referer': referer || (site() + '/'), 'Range': 'bytes=0-1023' },
            { 'User-Agent': UA, 'Accept': '*/*', 'Range': 'bytes=0-1023' },
            { 'User-Agent': UA, 'Accept': '*/*' }
        ];
        for (var i = 0; i < tries.length; i++) {
            var res = null;
            try { res = await requestGet(url, tries[i]); } catch (e) {
                res = null;
                lastProbe = { url: url, status: 0, type: '', body: '',
                              err: (e && e.message) || String(e) };
            }
            if (!res || !res.status || res.status >= 400) {
                if (res && res.status) {
                    lastProbe = { url: url, status: res.status, type: headerOf(res, 'content-type'),
                                  body: String(res.body || '').slice(0, PROBE_KEEP) };
                }
                continue;
            }
            var type = headerOf(res, 'content-type').toLowerCase();
            var head = String(res.body || '').slice(0, 64);
            // a transport that does not follow redirects hands back the 307 itself:
            // cinecloud's server buttons are redirectors, and the player follows them
            var redirect = res.status >= 300 && res.status < 400 && /cinecloud\.top\/f\//.test(url);
            var mediaish = redirect
                || /mpegurl|video\/|octet-stream|mp2t|dash\+xml/.test(type)
                || /^#EXTM3U/.test(head)                                  // a playlist speaks for itself
                || /^\s*#EXT/.test(head)
                || head.charCodeAt(0) === 0                               // binary, not text
                || (!type && /\.(m3u8|mp4|mkv|m4v|webm|mpd)(\?|$)/i.test(url));  // bridge gave no headers
            if (mediaish) {
                var hdrs = { 'User-Agent': UA, 'Accept': '*/*' };
                if (tries[i].Referer) hdrs.Referer = tries[i].Referer;
                return { headers: hdrs, size: sizeFrom(res) };
            }
            lastProbe = { url: url, status: res.status, type: headerOf(res, 'content-type'),
                          body: String(res.body || '').slice(0, PROBE_KEEP) };
        }
        return null;
    }

    var CSRF_META_RE = /<meta[^>]+name=["']?(X-CSRF-TOKEN|csrf[^"'>]*)["']?[^>]+content=["']([^"']+)["']/i;

    /**
     * A player page that carries `needTs = false` answers a plain `a=play` — the
     * site's own way of saying "no timestamp needed here". Asking costs one request
     * and saves the viewer a whole Cloudflare popup (§31).
     */
    async function playerWithoutCheck(playerUrl, page) {
        var api = firstMatch(/apiUrl\s*[:=]\s*["']([^"']+)["']/, page);
        api = api ? absTo(playerUrl, api) : playerUrl;
        var csrf = CSRF_META_RE.exec(page);
        var body = 'a=play' + (csrf ? '&' + encodeURIComponent(csrf[1]) + '=' + encodeURIComponent(csrf[2]) : '');
        var out;
        try {
            out = await requestPost(api, {
                'User-Agent': UA,
                'Accept': 'application/json, text/plain, */*',
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
                'X-CSRF-Token': csrf ? csrf[2] : '',
                'Referer': playerUrl
            }, body);
        } catch (e) { return ''; }
        var hit = pickMedia((out && out.body) || '');
        if (hit) trace('b' + BUILD + ' player needs no check: ' + shortAddr(hit));
        return hit;
    }

    /** read the media URL out of a hub.vidzer.me / streambox.one player page */
    async function mediaFromPlayer(playerUrl, referer, depth) {
        depth = depth || 0;
        var page;
        try { page = await fetchText(playerUrl, referer); } catch (e) { return ''; }
        if (/^\s*#EXTM3U/.test(page)) return playerUrl;       // the address IS the playlist
        var media = pickMedia(page);
        if (media && media !== playerUrl) return media;
        if (/needTs\s*=\s*false/i.test(page)) {
            var opened = await playerWithoutCheck(playerUrl, page);
            if (opened) return opened;
        }
        if (depth < 1) {                                      // one embedded player deep
            var ifr = /<iframe[^>]+src=["']([^"']+)["']/i.exec(page);
            if (ifr) {
                var next = abs(decode(ifr[1]));
                if (next && next !== playerUrl) return mediaFromPlayer(next, playerUrl, depth + 1);
            }
        }
        return '';
    }

    // ---------------------------------------------- the file host (§12)
    //
    // The post's links all point at cinecloud.top/f/<token>. That page gates its
    // buttons behind Turnstile, but the gate is on the *page*, not on the unlock
    // call: POST /f/<token>/unlock answers {ok:true, html:"<a href=\"/f/<server>\">…"}
    // — and with a real token it hands out the movie's own servers instead of the
    // 60-second "Watch Online (HD).mp4" teaser it serves when nobody passed the
    // check. A server button is a redirector: GET it and the host answers 307 with
    // a direct video/mp4 on Cloudflare R2, ranges included. So the button URL is a
    // playable stream in its own right — no need to dig out the final address.

    var QUALITY_RE = /\b(4k|uhd|2160p?|1440p?|2k|1080p?|720p?|480p?|360p?)\b/i;

    /**
     * What the file host serves when its own check has not been passed (b34).
     *
     * With an invalid token every one of the ten unlock buttons points at the same
     * artefact — https://pub-<id>.r2.dev/CINEFREAK.NET%20-%20Watch%20Online%20(HD).mp4 —
     * and that bucket answers 403 "This bucket cannot be viewed … not publicly
     * accessible". So the buttons are not pages, and they are not the film: they are
     * one placeholder file that nobody can fetch. Calling that "servers are pages,
     * not files" sent the reader looking for a parser bug that does not exist.
     */
    /**
     * Why a server button did not become a stream, in one sentence (b35).
     *
     * The phone gives us nothing but the label, and b34's label assumed the placeholder —
     * which was wrong on the device, because the probe there never even got a reply. So:
     * name the failure we actually saw, keep the fourth case honest, and let the trace line
     * carry the status and the first words of the body.
     */
    function probeWhy(probe, label) {
        if (!probe) return 'no answer from the server' + (label ? ' · ' + label : '');
        if (!probe.status) {
            return 'no answer from the server' +
                (probe.err ? ' (' + shortMsg(probe.err) + ')' : '') + (label ? ' · ' + label : '');
        }
        if (isHostPlaceholder(probe.body, probe.url)) {
            return 'the host served its placeholder, not the film (it needs the app\'s own check)';
        }
        if (/Just a moment|Enable JavaScript and cookies|cf-challenge|challenge-platform|Attention Required/i
            .test(String(probe.body || ''))) {
            return 'the host answered with a check page, not the film' + (label ? ' · ' + label : '');
        }
        return 'servers are pages, not files' + (label ? ' · ' + label : '') +
            (probe.status ? ' (HTTP ' + probe.status + (probe.type ? ' ' + String(probe.type).split(';')[0] : '') + ')' : '');
    }

    /** cinecloud.top/f/BM9SzWfok… → the host plus enough of the id to find it in the log */
    function probeLabel(url) {
        var m = /^https?:\/\/([^/]+)\/(?:f\/)?([A-Za-z0-9_\-]*)$/.exec(String(url || ''));
        if (!m) return shortMsg(String(url || ''));
        return m[1] + '/…' + m[2].slice(-10);
    }

    function isHostPlaceholder(body, url) {
        var raw = String(body || '');
        var hay = raw + ' ' + stripTags(raw) + ' ' + String(url || '');
        return /This bucket cannot be viewed|not publicly accessible at this URL|CINEFREAK\.NET\s*-\s*Watch Online/i
            .test(hay);
    }

    /**
     * The qualities the plugin lists and follows: 720p and 1080p (build 24). 480p is
     * too poor to watch on a phone and 4K is a 19 GB download, so neither belongs in
     * the list; a row that names no quality at all is kept, because that is the only
     * shape an old page uses for its single watch link.
     */
    function wantedQuality(label) {
        var q = qualityOf(label);
        return q === undefined || q === 720 || q === 1080;
    }

    function qualityOf(label) {
        var m = QUALITY_RE.exec(label || '');
        if (!m) return undefined;
        var t = m[1].toLowerCase();
        if (t === '4k' || t === 'uhd') return 2160;
        if (t === '2k') return 1440;
        return parseInt(t, 10);
    }

    function bytesOf(label) {
        var m = /\b(\d+(?:\.\d+)?)\s*(GB|MB)\b/i.exec(label || '');
        if (!m) return 0;
        var n = parseFloat(m[1]);
        return Math.round(m[2].toUpperCase() === 'GB' ? n * 1024 * 1024 * 1024 : n * 1024 * 1024);
    }

    /**
     * The file pages worth resolving: a "Watch Online" to play (the best one up to
     * 1080p — a 19 GB 4K file is a poor default for streaming) and the best
     * "Download" for people who want the largest file.
     */
    /**
     * Which rows the plugin follows: the 720p and 1080p file pages, nothing else.
     * 480p is left alone, and so is any 4K / "pack" row — those are the addresses a
     * viewer on a phone will not use. Highest quality first, and one entry per
     * address, because the same file page can appear as both a watch and a download.
     */
    var FOLLOW_QUALITIES = [1080, 720];

    var candStats = { watchSkipped: 0 };   // what b37 refused to follow, for the log

    /**
     * The only addresses this plugin follows (b37, by request): the **Download** rows'
     * cinecloud file pages.
     *
     * `Watch Online` is the site's own embedded player. It used to be allowed to win a
     * quality slot over a download row, which meant an "online player" page could be the
     * thing we unlocked. It is now never followed: 720p and 1080p download pages only.
     * If a page offers *only* a watch link, the plugin says so instead of quietly using it.
     */
    function fileCandidates(links) {
        var out = [];
        candStats.watchSkipped = 0;
        (links || []).forEach(function (l) {
            if (!l || !l.url || !/cinecloud\.top\/f\//i.test(l.url)) return;
            if (/watch online/i.test(l.label || '')) { candStats.watchSkipped++; return; }
            var q = qualityOf(l.label);
            if (FOLLOW_QUALITIES.indexOf(q) === -1) return;
            out.push({
                url: l.url,
                label: l.label || '',
                kind: 'download',
                quality: q,
                bytes: bytesOf(l.label)
            });
        });
        // one row per quality: 1080p, then 720p. A title page lists many addresses and
        // each one costs the viewer a real captcha, so two is the whole list.
        var perQuality = {};
        out.forEach(function (c) { if (!perQuality[c.quality]) perQuality[c.quality] = c; });
        return FOLLOW_QUALITIES.map(function (q) { return perQuality[q]; })
            .filter(function (c) { return !!c; });
    }

    // The unlock answer is a list of buttons from several different hosts. Their CSS
    // class is the site telling us which one it is (the CloudStream extension maps
    // exactly these, §31 — btn-cloud/btn-instant/btn-fastvz/btn-pixel), so read the
    // class as well as the label instead of guessing from "Stream Online" alone.
    var SERVER_HOST_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*(?:hubcloud|hubdrive|neodrive|streambox|vidzer|pixeldrain|gofile|hubcdn)\.[a-z]/i;

    function classifyServer(cls, label) {
        cls = String(cls || ''); label = String(label || '');
        if (/btn-fastvz/i.test(cls) || /FAST CLOUD \[VZ\]/i.test(label)) return 'vidzer';
        if (/btn-pixel/i.test(cls) || /pixeldrain/i.test(label)) return 'pixel';
        if (/btn-instant2/i.test(cls) || /Instant Download \[V2\]/i.test(label)) return 'hc2';
        if (/btn-instant/i.test(cls) || /Instant Download/i.test(label)) return 'hc';
        if (/btn-cloud/i.test(cls) || /\bResumable\b/i.test(label)) return 'hc';
        if (/btn-fastcdn|btn-fast(?!vz)/i.test(cls) || /FAST CLOUD|\[FSL\]/i.test(label)) return 'fast';
        if (/btn-stream/i.test(cls) || /stream online/i.test(label)) return 'stream';
        return 'other';
    }

    /** the server buttons an unlock answers with: [{url,label,cls,host}] */
    function unlockButtons(html) {
        var out = [], seen = {}, re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi, m;
        while ((m = re.exec(html || ''))) {
            var at = m[1];
            var label = tidy(stripTags(m[2]));
            var href = attr(at, 'href') || attr(at, 'hx-get') || '';
            var token = /^\/f\/([A-Za-z0-9_\-]+)$/.exec(href);
            var full = token ? 'https://cinecloud.top' + href
                : (/^https?:\/\//.test(href) ? decode(unescapeUrl(href)) : '');
            if (!full) continue;
            if (!token && !SERVER_HOST_RE.test(full)) continue;   // nav, Telegram, adverts
            if (seen[full]) continue;
            seen[full] = 1;
            var cls = attr(at, 'class') || '';
            out.push({
                url: full,
                label: label,
                cls: cls,
                host: classifyServer(cls, label),
                hx: !!attr(at, 'hx-get')
            });
        }
        return out;
    }

    /**
     * The tail such a page appends to its own href, verbatim from the extension:
     *   getElementById("x").href += "&t=" + new Date().getMinutes()
     * The href in the HTML is therefore incomplete, which is why a plain scrape of
     * those pages yields dead addresses (§31). Returns ["&t=42", …].
     */
    function hrefTails(html, now) {
        var out = [], re = /href\s*\+=\s*["']([^"']*)["']\s*\+\s*new Date\(\)\.(getTime|getMinutes)\(\)/gi, m;
        while ((m = re.exec(html || ''))) {
            var d = new Date(now || Date.now());
            out.push(m[1] + (m[2] === 'getTime' ? d.getTime() : d.getMinutes()));
        }
        return out;
    }

    /** file candidates on a server/download page: [{url}] or [{hx}] */
    function hostCandidates(pageUrl, html) {
        var out = [], seen = {}, re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi, m;
        var tails = hrefTails(html);
        var add = function (item) {
            var k = item.hx || item.url;
            if (!k || seen[k]) return;
            seen[k] = 1;
            out.push(item);
        };
        while ((m = re.exec(html || ''))) {
            var at = m[1];
            var label = tidy(stripTags(m[2]));
            var href = attr(at, 'href');
            var hx = attr(at, 'hx-get');
            var cls = attr(at, 'class') || '';
            var id = attr(at, 'id') || '';
            var looks = id === 'download' || /download|hubcloud\.php|gamerxyt|workers\.dev|cdn\.vidzer|fa-file-download/i
                .test(href + ' ' + cls + ' ' + label);
            if (href && looks) {
                var full = absTo(pageUrl, decode(unescapeUrl(href)));
                tails.forEach(function (t) { add({ url: full + t }); });
                add({ url: full });
            }
            if (hx) add({ hx: absTo(pageUrl, decode(unescapeUrl(hx))) });
        }
        return out;
    }

    /** follow a server page to something that really answers like a video */
    async function deepServer(addr, referer) {
        var page;
        try { page = await fetchText(addr, referer); } catch (e) { return null; }
        if (!page || page.length < 80) return null;

        var found = pickMedia(page);
        if (found && found !== addr) {
            var ok = await probeMedia(found, addr);
            if (ok) return { url: found, check: ok };
        }

        var cands = hostCandidates(addr, page);
        for (var i = 0; i < cands.length && i < 6; i++) {
            var c = cands[i];
            var target = '';
            if (c.hx) {
                var res = null;
                try {
                    res = await requestGet(c.hx, {
                        'User-Agent': UA, 'HX-Request': 'true', 'Accept': '*/*', 'Referer': addr
                    });
                } catch (e) { res = null; }
                var redirect = (res && headerOf(res, 'hx-redirect')) || '';
                target = pickMedia((res && res.body) || '') || (redirect ? absTo(addr, redirect) : '');
                if (!target) continue;
            } else {
                target = c.url;
            }
            var check = await probeMedia(target, addr);
            if (!check) continue;
            trace('b' + BUILD + ' host link ' + shortAddr(target) + (c.hx ? ' (htmx)' : ''));
            return { url: target, check: check };
        }
        return null;
    }

    /**
     * One file page -> a checked, playable stream. The token comes from the app's
     * solveCaptcha; without it the host only serves the teaser, so nothing is
     * returned rather than a 60-second advert labelled "1080p".
     */
    /**
     * The local bridge (`bridge/bridge.py`): a process the viewer starts on the same
     * machine, which owns a real Chromium window and can therefore pass a Cloudflare
     * check that this sandbox never can. It answers with the media address it saw on
     * the wire. Not running → every call below behaves exactly as before.
     */
    var BRIDGE = 'http://127.0.0.1:8791';

    async function bridgeStream(fileUrl, cand) {
        var res = null;
        try {
            res = await requestGet(BRIDGE + '/resolve?u=' + encodeURIComponent(fileUrl),
                { 'User-Agent': UA, 'Accept': 'application/json' });
        } catch (e) { return { down: true }; }                    // no bridge: not an error

        // anything other than a clean answer means "no bridge here" — never a row
        if (!res || (res.status !== 200 && res.status !== 206)) {
            var why = '';
            try { why = (parseJson(res && res.body) || {}).error || ''; } catch (e) { why = ''; }
            if (why && res.status >= 500) return { err: 'bridge: ' + shortMsg(why) };
            return { down: true };
        }

        var j = parseJson(res.body);
        if (!j || !j.url) return { err: 'bridge: no address' };

        var check = await probeMedia(j.url, fileUrl);
        if (!check) return { err: 'bridge: address is not a video' };
        if (check.size && cand.bytes && check.size * 8 < cand.bytes) {
            return { err: 'teaser only, not the film' };
        }
        trace('b' + BUILD + ' bridge served ' + shortAddr(j.url));
        return {
            stream: new StreamResult({
                url: j.url,
                source: 'CineFreak' + (cand.quality ? ' · ' + cand.quality + 'p' : ''),
                quality: cand.quality || undefined,
                headers: check.headers
            })
        };
    }

    async function resolveFilePage(cand, referer, budget) {
        var fileUrl = cand.url;
        var res;
        try { res = await requestGet(fileUrl, headers(fileUrl)); } catch (e) { res = null; }
        if (!res || !res.body) return { err: 'file page' };

        // 0. the bridge first: it costs the viewer no captcha at all
        var via = await bridgeStream(fileUrl, cand);
        if (via && via.stream) return { stream: via.stream, viaBridge: true };
        if (via && via.err) return { err: via.err };

        var key = findTsKey(res.body);
        var buttons = null, lastWhy = '';

        // A Turnstile token is single-use: if the host answers "expired" the
        // token was already spent (a retried request, a second tab, the app's
        // own probe). Solve a *fresh* one and post again before giving up.
        for (var attempt = 0; attempt < 2 && !buttons; attempt++) {
            // a second solve costs the viewer a real popup: only worth one when
            // there is no other row left to try (build 25)
            if (attempt > 0) {
                if (!budget || !(budget.retries > 0)) {
                    trace('b' + BUILD + ' not asking for a second check on this row — another row is next');
                    break;
                }
                budget.retries -= 1;
            }
            var ts = await captchaToken(key, fileUrl, attempt > 0);
            if (!ts) return { err: typeof solveCaptcha === 'function' ? 'check failed' : 'no captcha API' };

            var nonce = '';
            try {
                var nj = parseJson((await requestGet(fileUrl + '/n', headers(fileUrl))).body);
                nonce = nj && nj.n ? String(nj.n) : '';
            } catch (e) { /* the nonce is optional: unlock takes the token alone */ }

            var out;
            try {
                out = await requestPost(fileUrl + '/unlock', {
                    'User-Agent': UA,
                    'Accept': 'application/json, text/plain, */*',
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'X-Requested-With': 'XMLHttpRequest',
                    'Origin': 'https://cinecloud.top',
                    'Referer': fileUrl
                }, 'ts=' + encodeURIComponent(ts) + '&bc=' + encodeURIComponent(nonce));
            } catch (e) { return { err: 'unlock' }; }

            var j = parseJson(out.body);
            if (j && j.ok === true) {
                buttons = unlockButtons(j.html);
                if (!buttons.length) return { err: 'no servers' };
            } else {
                lastWhy = (j && (j.message || j.msg)) || ('unlock ' + (out.status || '?'));
                trace('b' + BUILD + ' unlock attempt ' + (attempt + 1) + ': ' + lastWhy);
            }
        }
        if (!buttons) {
            return { err: '/' + String(lastWhy).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 46) };
        }

        // Stream Online / Instant first, then any other server. A button is not
        // always the file: some of them are player pages, which is what produced
        // "served a page, not a video" in the app (§29). So each address is probed,
        // and if it answers with HTML it is opened once to look for the media inside
        // (`#EXTM3U`, a jwplayer source, an iframe). Three servers at most.
        // stream / instant first (proven to unlock), then the hubcloud family, then
        // whatever the site calls the rest. The class decides, not the wording (§31).
        var rank = { stream: 0, hc: 1, hc2: 1, fast: 2, vidzer: 3, pixel: 4, other: 5 };
        var order = buttons.slice().sort(function (a, b) {
            return (rank[a.host] === undefined ? 9 : rank[a.host]) -
                   (rank[b.host] === undefined ? 9 : rank[b.host]);
        });
        buttons.forEach(function (b) {
            if (!b.host && /stream online|instant/i.test(b.label) && order.indexOf(b) === -1) order.unshift(b);
        });

        var seenAddr = {}, lastWhy = 'served a page, not a video';
        var firstServer = order.length ? shortAddr(order[0].url) : '';
        for (var i = 0; i < order.length && i < 3; i++) {
            var addr = order[i].url;
            if (!addr || seenAddr[addr]) continue;
            seenAddr[addr] = 1;
            // Where each server actually pointed. A dump of this line is the whole
            // difference between "the host is odd" and "the host is wrong" (§30).
            trace('b' + BUILD + ' server ' + (i + 1) + ': ' + shortAddr(addr) +
                  ' (' + String(order[i].label || 'server').slice(0, 24) + ')' +
                  (order[i].host && order[i].host !== 'other' ? ' [' + order[i].host + ']' : ''));

            var mediaUrl = addr;
            var check = await probeMedia(mediaUrl, fileUrl);
            if (!check) {
                // the server page itself: its own download buttons, htmx answers, and
                // the minute-tail those pages append to their hrefs (§31)
                var host = null;
                try { host = await deepServer(addr, fileUrl); } catch (e) { host = null; }
                if (host) { mediaUrl = host.url; check = host.check; }
            }
            if (!check) {
                var deep = '';
                try { deep = await mediaFromPlayer(addr, fileUrl, 1); } catch (e) { deep = ''; }
                if (deep && deep !== addr) {
                    mediaUrl = deep;
                    check = await probeMedia(mediaUrl, addr);
                }
            }
            if (!check) {
                lastWhy = probeWhy(lastProbe, firstServer);
                // and say it out loud once per candidate: the next run should not have to guess
                trace('b' + BUILD + ' probe ' + probeLabel(addr) + ': ' +
                      (lastProbe ? 'HTTP ' + lastProbe.status + ' ' +
                          String(lastProbe.type || '').split(';')[0] +
                          (lastProbe.err ? ' ' + shortMsg(lastProbe.err)
                                         : (bodyHint(lastProbe) ? ' · ' + bodyHint(lastProbe).slice(0, 60) : ''))
                                  : 'no reply'));
                continue;
            }

            // a teaser is orders of magnitude smaller than the size on the row's label
            if (check.size && cand.bytes && check.size * 8 < cand.bytes) {
                return { err: 'teaser only, not the film' };
            }
            return {
                stream: new StreamResult({
                    url: mediaUrl,
                    source: 'CineFreak' + (cand.quality ? ' · ' + cand.quality + 'p' : ''),
                    quality: cand.quality || undefined,
                    headers: check.headers
                })
            };
        }
        return { err: lastWhy };
    }

    /**
     * Resolves one episode/movie to a real, checked media URL — or null when the app
     * cannot pass the site's check (no solveCaptcha, a failed challenge, an upload
     * still being prepared …), in which case the caller falls back to §10.
     */
    // ------------------------------------------- the site's own DIRECT player (§16)
    //
    // The post also ships `DIRECT = {"m":"https://streambox.one/e/<id>"}` — the
    // exact address the page opens when you press play on a "Stream Studio" title.
    // Its own comments say that player "opens at once, paused, with its own play
    // button; no card, no loader, no Turnstile", so this route needs no captcha at
    // all: read the address, follow it, pull the media URL out of the player page
    // and check it before offering it. On titles whose direct address is already a
    // file this plays with no challenge whatsoever.

    function findDirect(html) {
        var m = /DIRECT\s*=\s*\{([^}]*)\}/.exec(html || '');
        if (!m) return '';
        var one = /"(?:m|movie|default)"\s*:\s*"([^"]+)"/.exec(m[1]);
        var url = one ? one[1] : ((/"([^"]*https?:\/\/[^"]+)"/.exec(m[1]) || [])[1] || '');
        return url ? abs(unescapeUrl(url)) : '';
    }

    function shortAddr(u) {
        return String(u || '').replace(/^https?:\/\//, '').replace(/[?#].*$/, '').slice(0, 60);
    }

    /**
     * The hub answers without its proof with a **shell playlist**: 900 six-second
     * entries of exactly 56 400 bytes that hold no H.264 in them at all. A real
     * VOD never has identical segment sizes, so two samples of the same length
     * are proof enough that there is no film behind the address — and offering it
     * would put a row in the list that "plays" nothing.
     */
    async function placeholderPlaylist(url) {
        var text;
        try { text = await fetchText(url); } catch (e) { return false; }
        if (!/#EXTINF/i.test(text) || /#EXT-X-STREAM-INF/i.test(text)) return false;
        var segs = String(text).split(/\r?\n/)
            .map(function (l) { return l.trim(); })
            .filter(function (l) { return l && l.charAt(0) !== '#'; });
        if (segs.length < 3) return false;
        var one = absTo(url, segs[0]), two = absTo(url, segs[Math.floor(segs.length / 2)]);
        if (!one || !two) return false;
        var size = async function (u) {
            try { return sizeFrom(await http_get(u, { 'User-Agent': UA, Referer: url, Range: 'bytes=0-1' })); }
            catch (e) { return 0; }
        };
        var a = await size(one), b = await size(two);
        return a > 0 && a === b;
    }

    async function directStreams(pageUrl, html, diag) {
        var note = function (why) { if (diag) diag.direct = why; return null; };
        var addr = findDirect(html);
        if (!addr) return note('');
        var mediaUrl = /\.(m3u8|mp4|mkv|m4v|webm|mpd)(\?|$)/i.test(addr)
            ? addr
            : await mediaFromPlayer(addr, pageUrl, 1);      // the player page may carry it
        if (!mediaUrl) return note('browser only · ' + shortAddr(addr));
        if (/\.m3u8(\?|$)/i.test(mediaUrl) && await placeholderPlaylist(mediaUrl)) {
            return note('browser only, shell here · ' + shortAddr(addr));
        }
        var check = await probeMedia(mediaUrl, addr);
        if (!check) return note('browser only, not a file · ' + shortAddr(addr));
        return [new StreamResult({ url: mediaUrl, source: 'StreamBox', headers: check.headers })];
    }

    // `diag` carries back the reason the site's own player yielded nothing: a
    // bare null tells the user and the maintainer nothing.
    async function playerStreams(pageUrl, html, epId, diag) {
        var note = function (why) { if (diag) diag.reason = why; return null; };
        var key = findPlayKey(html);
        if (!key) return note('no play key on the page');
        var ep = playEp(html, epId);
        if (!ep) return note('no episode id');

        var cacheKey = pageUrl + '|' + ep;
        var hit = playCache.get(cacheKey);
        if (hit && Date.now() - hit.at < PLAY_TTL) return hit.streams;

        var api = site() + '/wp-json/cf/v1/pl/' + key;
        var siteKey = findTsKey(html);

        var token = await captchaToken(siteKey, pageUrl);
        if (!token) return note('captcha for the player unavailable');
        var out = await playApiCall(api, ep, token);
        if (out.json && out.json.need === 'ts') {             // stale token: one fresh check
            delete tsTokens[siteKey + '|' + pageUrl];
            token = await captchaToken(siteKey, pageUrl, true);
            if (!token) return note('captcha for the player unavailable');
            out = await playApiCall(api, ep, token);
        }
        var state = out.json || {};
        // "uploading", "limited", "unavailable" …: the site's own answer is
        // the most useful line a user can be shown
        if (state.state !== 'ready' || !state.url) {
            return note('player says ' + (state.state || ('HTTP ' + (out.status || '?'))) +
                        (state.message ? ' (' + shortMsg(state.message) + ')' : ''));
        }

        var playerUrl = unescapeUrl(state.url);
        var mediaUrl = /\.(m3u8|mp4|mkv|m4v|webm|mpd)(\?|$)/i.test(playerUrl)
            ? playerUrl
            : await mediaFromPlayer(playerUrl, pageUrl, 0);
        if (!mediaUrl) return note('player page gave no media URL');

        var check = await probeMedia(mediaUrl, playerUrl);
        if (!check) return note('player URL is not a video');  // a page, not a video: never offer it

        var player = /streambox\.one/i.test(playerUrl) ? 'StreamBox'
            : (/vidzer\.me/i.test(playerUrl) ? 'CineFreak Player' : 'CineFreak');
        var streams = [new StreamResult({
            url: mediaUrl,
            source: player,
            headers: check.headers
        })];
        if (playCache.size > 20) playCache.clear();
        playCache.set(cacheKey, { at: Date.now(), streams: streams });
        return streams;
    }

    // ------------------------------------------------------------------ loadStreams

    async function loadStreams(url, cb) {
        try {
            var pageUrl = cleanPageUrl(url);
            trace('b' + BUILD + ' loadStreams ' + pageUrl);
            var html = await fetchText(pageUrl);
            var id = episodeIdFromUrl(url);
            // The final row is a handoff to the browser, and the site's player uses
            // ?cfep= to open the right pack. Parsing wants the bare page; the person
            // wants their episode, so keep both.
            var handoffUrl = id ? pageUrl + (pageUrl.indexOf('?') > -1 ? '&' : '?') +
                'cfep=' + encodeURIComponent(id) : pageUrl;
            var links = [];

            var eps = parseEpisodes(html, pageUrl);

            if (id) {
                var ep = eps.filter(function (e) { return e.id === id; })[0];
                if (ep) links = ep.streams;
            } else if (eps.length) {
                // loadStreams was called on the show page itself (no "?cfep=…"):
                // hand back the first episode rather than a pile of unlabelled links
                id = eps[0].id;             // the site's player needs an episode too
                links = eps[0].streams;
            }

            if (!links.length) {
                var movie = movieLinks(html);
                if (movie.length) links = movie;
            }

            // 1. the file host, unlocked with the app's captcha token (§12): the only
            //    route that yields a real file, checked before it is offered
            var made = [], notes = [];
            var cands = fileCandidates(links);
            // Every solve is a Cloudflare popup the viewer has to answer. One per
            // row, and a retry only when there is no second row to try instead —
            // so 1080p + 720p costs two popups, never three (build 25).
            var budget = { retries: cands.length > 1 ? 0 : 1 };
            if (!cands.length) {
                notes.push(candStats.watchSkipped
                    ? 'only the online player is linked here; this build follows download rows only'
                    : 'no file links on the page');
            }
            for (var i = 0; i < cands.length && made.length < 2; i++) {
                var got = null;
                try { got = await resolveFilePage(cands[i], pageUrl, budget); }
                catch (e) { got = { err: (e && e.message) || 'file host' }; }
                if (got && got.stream && !made.some(function (m) { return m.url === got.stream.url; })) {
                    made.push(got.stream);
                    // the bridge already costs the viewer nothing; one row is enough
                    if (got.viaBridge) break;
                }
                else if (got && got.err) {
                    var said = brief(got.err);                 // dedupe on what is shown
                    if (notes.indexOf(said) === -1) notes.push(said);
                }
            }

            // 2. Nothing else is tried. The site's embedded player and its DIRECT
            //    address are not followed at all: that is the page's own player link,
            //    not a file, and it has been empty site-wide since 2026-12-18 (§25).
            //    One honest source beats three that answer with a web page.
            trace('b' + BUILD + ' links=' + links.length +
                  ' following=' + (cands.map(function (c) { return c.quality; }).join('/') || '-') +
                  'p candidates=' + cands.length +
                  (candStats.watchSkipped ? ' watch-skipped=' + candStats.watchSkipped : '') +
                  ' captchas=' + solveCount +
                  ' unlocked=' + made.length +
                  (notes.length ? ' notes=' + notes.join(' · ') : ''));

            if (made.length) {
                trace('b' + BUILD + ' serving ' + made.map(function (m) { return m.quality + ' ' + m.url; }).join(' | '));
                cb({ success: true, data: made });
                return;
            }

            // 4. Nothing playable, so say so in ONE row.
            //
            //    The page's links are HTML, not media: handing them to the player
            //    is what produced thirteen rows of "Not a video" / "Unplayable",
            //    a wall that hides the one piece of information that matters. One
            //    row, and its label is the reason.
            // a mock token explains every captcha failure after it — say it first
            var order = notes;
            if (mockSeen) order = ['CLI mock captcha (test only)'].concat(order);
            var why = order.join(' · ');
            trace('b' + BUILD + ' nothing playable: ' + why);
            cb({
                success: true,
                data: [new StreamResult({
                    url: handoffUrl,
                    source: 'CineFreak b' + BUILD + ' · ' + (why || 'nothing to play').slice(0, 185),
                    headers: { 'Referer': site() + '/', 'User-Agent': UA }
                })]
            });
        } catch (e) {
            cb({ success: false, errorCode: 'STREAM_ERROR', message: errText('streams', e) });
        }
    }

    // ------------------------------------------------------------------ exports

    globalThis.getHome = getHome;
    globalThis.search = search;
    globalThis.load = load;
    globalThis.loadStreams = loadStreams;
})();

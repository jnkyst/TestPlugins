/*
 * SkyStream VegaMovies provider
 * Use only media you are authorized to access.
 */

(function () {
    'use strict';

    // The manifest baseUrl is the fallback when the domain directory is unavailable.
    function base() {
        var configured = typeof manifest !== 'undefined'
            ? String(manifest.baseUrl || '').trim()
            : '';

        if (!/^https?:\/\/[^/]+/i.test(configured)) {
            throw new Error('Set a valid baseUrl in plugin.json');
        }

        return configured.replace(/\/+$/, '');
    }

    function hostOf(url) {
        var match = String(url || '').match(/^https?:\/\/([^/]+)/i);
        return match
            ? match[1].toLowerCase().replace(/^www\./, '')
            : '';
    }

    // The configured baseUrl is a directory/portal host, so content pages
    // live on other hosts. Every host already seen is remembered here so
    // links stay valid even when the site rotates its domain.
    var knownHosts = [];

    function rememberHost(url) {
        var host = hostOf(url);
        if (host && knownHosts.indexOf(host) < 0) knownHosts.push(host);
        return host;
    }

    function baseHost() {
        return hostOf(base());
    }

    function isKnownHost(url) {
        var host = hostOf(url);
        if (!host) return false;
        if (host === baseHost()) return true;
        if (knownHosts.indexOf(host) >= 0) return true;

        // Any VegaMovies content domain, whichever mirror is active now.
        return /(?:^|\.)vegamovie[sz]\.[a-z0-9.-]+$/i.test(host);
    }

    function decode(value) {
        return String(value || '')
            .replace(/&#x([0-9a-f]+);/gi, function (_, number) {
                return String.fromCharCode(parseInt(number, 16));
            })
            .replace(/&#(\d+);/g, function (_, number) {
                return String.fromCharCode(parseInt(number, 10));
            })
            .replace(/&amp;/gi, '&')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/ /gi, ' ');
    }

    function text(value) {
        return decode(
            String(value || '').replace(/<[^>]*>/g, ' ')
        ).replace(/\s+/g, ' ').trim();
    }

    function attr(tag, name) {
        var pattern =
            '(?:^|\\s)' +
            name +
            '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))';

        var match = String(tag || '').match(
            new RegExp(pattern, 'i')
        );

        return match
            ? decode(match[1] || match[2] || match[3] || '')
            : '';
    }

    function normalizeVegaUrl(url) {
        var value = String(url || '').trim();
        var root = siteRoot();

        if (!/^https?:\/\//i.test(value)) return value;

        // Saved VegaMovies links (old mirror domain, or the portal host) are
        // re-pointed at the resolved content host. Links on other hosts are
        // left untouched so episode payloads keep working after a rotation.
        if (isKnownHost(value) && hostOf(value) !== hostOf(root)) {
            return value.replace(/^https?:\/\/[^/]+/i, root);
        }

        return value;
    }

    function absolute(url) {
        url = decode(url || '').trim();

        if (/^https?:\/\//i.test(url)) {
            // The image proxy (img.<host>) must keep its own host, or its
            // encoded `u` parameter can never be read.
            if (/^https?:\/\/img\./i.test(url)) return url;
            return normalizeVegaUrl(url);
        }

        if (url.indexOf('//') === 0) {
            return normalizeVegaUrl('https:' + url);
        }

        if (url.charAt(0) === '/') {
            return siteRoot() + url;
        }

        return url ? siteRoot() + '/' + url : '';
    }

    // =====================================
    // HOLLYWOOD SECTION / DOMAIN RESOLUTION
    // =====================================
    // baseUrl points at the portal. The Hollywood Movies card there (and the
    // content domain behind it) is swapped regularly, so resolve it at run
    // time and never hardcode the landing domain.

    var siteCache = { root: '', at: 0 };
    var SITE_TTL = 10 * 60 * 1000;

    function siteRoot() {
        return siteCache.root || base();
    }

    function setSiteRoot(url) {
        var root = String(url || '').replace(/\/+$/, '');
        if (!/^https?:\/\/[^/]+/i.test(root)) return '';
        siteCache.root = root;
        siteCache.at = Date.now();
        rememberHost(root);
        return root;
    }

    // Follow the Hollywood Movies card: portal -> ?re=... hop ->
    // <domain>.free landing -> ?re=vg&t=2 -> final content host.
    async function resolveContentRoot() {
        if (siteCache.root && Date.now() - siteCache.at < SITE_TTL) {
            return siteCache.root;
        }

        var portal;
        try {
            portal = await get(base() + '/');
        } catch (error) {
            console.error('Portal load failed: ' + String(error));
            return '';
        }

        // Some portal pages store their destination in a Base64 variable and
        // redirect with JavaScript. Read the literal, not arbitrary scripts.
        var encodedTarget = portal.match(/\b(?:const|let|var)\s+encodedTarget\s*=\s*["']([A-Za-z0-9+\/_=-]+)["']/i);
        var landing = '';
        if (encodedTarget) {
            var decodedTarget = base64Decode(encodedTarget[1].replace(/-/g, '+').replace(/_/g, '/'));
            if (/^https?:\/\/[^\s/]+(?:[\/?#][^\s]*)?$/i.test(decodedTarget)) landing = decodedTarget;
        }

        // Prefer the card whose title mentions Hollywood.
        var cardHref = '';
        var cards = portal.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];

        for (var index = 0; index < cards.length; index++) {
            var label = text(cards[index]);
            if (!/hollywood/i.test(label)) continue;

            var tag = (cards[index].match(/^<a\b[^>]*>/i) || [])[0] || '';
            cardHref = absolute(attr(tag, 'href'));
            if (cardHref) break;
        }

        if (!cardHref) {
            var raw = portal.match(/href=["']([^"']*\?re=[A-Za-z0-9_-]+)["']/i);
            if (raw) cardHref = absolute(raw[1]);
        }

        if (!cardHref && !landing) {
            // A directly configured catalogue needs no portal traversal.
            if (/\bid=["']moviesGridMain["']/i.test(portal)) return setSiteRoot(base());
            throw new Error('Catalogue link not found at configured baseUrl');
        }

        var html = '';
        if (!landing) {
            try {
                html = await get(cardHref);
            } catch (error) {
                console.error('Hollywood section request failed: ' + String(error));
                return '';
            }
        }

        // Hop 1: meta refresh (or a plain link) to the landing domain.
        var refresh = html.match(/http-equiv=["']refresh["'][^>]*content=["'][^"']*url=([^"';]+)/i);

        if (refresh) {
            landing = decode(refresh[1]).trim();
        }

        if (!landing) {
            var direct = html.match(/href=["'](https?:\/\/[^"']+)["'][^>]*>\s*click here/i);
            if (direct) landing = direct[1];
        }

        if (!landing) {
            console.error('Landing domain not found in Hollywood section page');
            return '';
        }

        if (landing.indexOf('//') === 0) landing = 'https:' + landing;

        // Hop 2: the landing page carries the real entry link.
        var entry = '';

        try {
            var landingHtml = await get(landing);
            var hop = landingHtml.match(/href=["']([^"']*\?re=[A-Za-z0-9_=&-]+)["']/i);

            if (hop) {
                entry = hop[1].indexOf('//') === 0
                    ? 'https:' + hop[1]
                    : landing.replace(/\/+$/, '') + (hop[1].charAt(0) === '/' ? '' : '/') + hop[1];
            }
        } catch (error) {
            console.error('Landing page request failed: ' + String(error));
        }

        if (!entry) {
            setSiteRoot(landing);
            return siteCache.root;
        }

        // The entry link redirects to the live content host, and the request
        // bridge hides the redirect chain. Read the real origin from the
        // returned page instead: canonical URL first, then og:url.
        try {
            var finalHtml = await get(entry);
            var canonical = finalHtml.match(/<link\b[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i) ||
                finalHtml.match(/<meta\b[^>]*property=["']og:url["'][^>]*content=["']([^"']+)["']/i);

            if (canonical && /^https?:\/\//i.test(canonical[1])) {
                var origin = (decode(canonical[1]).match(/^https?:\/\/[^/]+/i) || [])[0];
                if (origin) {
                    setSiteRoot(origin);
                    return siteCache.root;
                }
            }

            setSiteRoot((entry.match(/^https?:\/\/[^/]+/i) || [])[0] || landing);
            return siteCache.root;
        } catch (error) {
            console.error('Content host request failed: ' + String(error));
            setSiteRoot((entry.match(/^https?:\/\/[^/]+/i) || [])[0] || landing);
            return siteCache.root;
        }
    }

    // Read the VegaMovies entry from the maintained domain directory. The
    // file URL is fixed; the catalogue origin is not. Cache successful reads
    // for ten minutes and fall back to the manifest on malformed/unavailable
    // data. Do not visit arbitrary URLs or execute scripts from the JSON.
    var DOMAIN_DIRECTORY = 'https://raw.githubusercontent.com/phisher98/Utils/main/domains.json';
    var DOMAIN_API = 'https://api.github.com/repos/phisher98/Utils/contents/domains.json';
    var sitePending = null;
    var directoryRetryAt = 0;
    var DIRECTORY_RETRY_DELAY = 60 * 1000;

    function directoryOrigin(value) {
        if (typeof value !== 'string') return '';
        var match = value.trim().match(/^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\/?$/i);
        if (!match || !/[a-z]/i.test(match[1].split('.').pop())) return '';
        return 'https://' + match[1].toLowerCase();
    }

    async function readDirectory(url, accept) {
        var response = await safeGet(url, { 'Accept': accept, 'User-Agent': 'SkyStream-VegaMovies' });
        if (!response || (response.status && (response.status < 200 || response.status >= 300))) {
            throw new Error('Domain directory HTTP ' + (response && response.status));
        }
        var data = JSON.parse(String(response.body || ''));
        // GitHub's contents API may return either raw JSON or a Base64 envelope.
        if (data && data.encoding === 'base64' && typeof data.content === 'string') {
            data = JSON.parse(base64Decode(data.content.replace(/\s+/g, '')));
        }
        var root = directoryOrigin(data && data.vegamovies);
        if (!root) throw new Error('Invalid vegamovies domain in directory');
        return root;
    }

    function lookupDirectory() {
        // First valid result wins; a failure from either endpoint must not
        // prevent the other from succeeding.
        var calls = [
            readDirectory(DOMAIN_DIRECTORY, 'application/json'),
            readDirectory(DOMAIN_API, 'application/vnd.github.raw+json')
        ];
        return new Promise(function (resolve, reject) {
            var failures = 0;
            calls.forEach(function (call) {
                call.then(resolve, function () {
                    failures++;
                    if (failures === calls.length) reject(new Error('Both directory endpoints failed'));
                });
            });
        });
    }

    async function ensureSite() {
        if (siteCache.root && Date.now() - siteCache.at < SITE_TTL) return siteCache.root;
        if (sitePending) return sitePending;
        if (Date.now() < directoryRetryAt) return siteCache.root || base();
        sitePending = (async function () {
            try {
                var root = await withTimeout(lookupDirectory(), 8000, 'Domain directory request timed out');
                directoryRetryAt = 0;
                return setSiteRoot(root);
            } catch (error) {
                directoryRetryAt = Date.now() + DIRECTORY_RETRY_DELAY;
                console.warn('VegaMovies domain lookup unavailable; using last known or manifest domain.');
                return siteCache.root || base();
            }
        })();
        try { return await sitePending; }
        finally { sitePending = null; }
    }

    function directImageUrl(rawUrl) {
        var source = String(rawUrl || '').trim();

        // Use the untouched value: absolute() re-points VegaMovies hosts at
        // the content domain, which would drop the img. proxy subdomain.
        var url = /^https?:\/\//i.test(source) ? source : absolute(source);

        // VegaMovies' og:image is an image-proxy URL. SkyStream's image
        // loader may reject that proxied WebP response. The proxy's `u`
        // parameter contains the original image URL encoded with Base64.
        // The proxy host rotates with the content domain (img.<host>), so
        // match the family instead of one fixed name.
        var imageHost = hostOf(url);
        var isProxy = /^img\./i.test(imageHost) ||
            imageHost === 'img.' + baseHost() ||
            imageHost === baseHost();

        if (isProxy) {
            var match = url.match(/[?&]u=([^&]+)/i);

            if (match) {
                try {
                    var encoded = decodeURIComponent(match[1])
                        .replace(/-/g, '+')
                        .replace(/_/g, '/');

                    // Pad to a multiple of four before decoding.
                    while (encoded.length % 4) encoded += '=';

                    var original = base64Decode(encoded);

                    if (/^https:\/\/image\.tmdb\.org\/t\/p\/[^\s]+$/i.test(original)) {
                        // Ask TMDB for a normal JPEG size; the proxy's
                        // "original" variant is what the app tended to reject.
                        return original.replace(
                            /^(https:\/\/image\.tmdb\.org\/t\/p\/)[^/]+\//i,
                            '$1w500/'
                        );
                    }
                } catch (error) {
                    console.error('Could not decode poster URL: ' + String(error));
                }
            }
        }

        return url;
    }

    function tmdbSize(url, size) {
        return String(url || '').replace(
            /^(https:\/\/image\.tmdb\.org\/t\/p\/)[^/]+(\/[A-Za-z0-9]+\.(?:jpe?g|png|webp))$/i,
            '$1' + size + '$2'
        );
    }

    // =====================================
    // HTTP BRIDGE
    // =====================================
    // SkyStream exposes http_get/http_post with an optional callback. Some
    // builds return a promise, others only invoke the callback, so support
    // both instead of assuming a return value.

    function bridgeRequest(method, url, headers, body) {
        return new Promise(function (resolve, reject) {
            var settled = false;
            var finished = false;

            var timer = setTimeout(function () {
                if (!finished) fail(new Error('Request timed out: ' + url));
            }, /\/\/[^/]*vcloud\./i.test(url) ? 60000 : 15000);

            function done(response) {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                resolve(response);
            }

            function fail(error) {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                reject(error);
            }

            try {
                var maybe = method === 'post'
                    ? http_post(url, headers, body, done)
                    : http_get(url, headers, done);

                if (maybe && typeof maybe.then === 'function') {
                    maybe.then(function (response) {
                        if (response) done(response);
                    }, function (error) {
                        if (settled) return;
                        settled = true;
                        fail(error);
                    });
                } else if (maybe) {
                    done(maybe);
                }
            } catch (error) {
                fail(error);
            }
        });
    }

    async function safeGet(url, headers) {
        return bridgeRequest('get', url, headers || {}, null);
    }

    async function safePost(url, headers, body) {
        return bridgeRequest('post', url, headers || {}, body);
    }

    function isSourcePage(url) {
        return isKnownHost(url);
    }

    async function get(url) {
        var response = await safeGet(url, {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'text/html,application/xhtml+xml'
        });

        if (
            !response ||
            (
                response.status &&
                (response.status < 200 || response.status >= 400)
            )
        ) {
            throw new Error(
                'HTTP request failed: ' +
                (response && response.status)
            );
        }

        return String(response.body || '');
    }

    // =====================================
    // BASE64 (no host dependency)
    // =====================================
    // The app runs on JavaScriptCore, which may not expose btoa/atob.
    // These local implementations keep every host working there too.

    var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

    function base64Encode(value) {
        var input = String(value || '');
        var output = '';
        var index;

        for (index = 0; index < input.length; index += 3) {
            var first = input.charCodeAt(index);
            var second = index + 1 < input.length ? input.charCodeAt(index + 1) : NaN;
            var third = index + 2 < input.length ? input.charCodeAt(index + 2) : NaN;

            var block = (first << 16) |
                ((isNaN(second) ? 0 : second) << 8) |
                (isNaN(third) ? 0 : third);

            output += B64_CHARS.charAt((block >> 18) & 63);
            output += B64_CHARS.charAt((block >> 12) & 63);
            output += isNaN(second) ? '=' : B64_CHARS.charAt((block >> 6) & 63);
            output += isNaN(third) ? '=' : B64_CHARS.charAt(block & 63);
        }

        return output;
    }

    function base64Decode(value) {
        var input = String(value || '').replace(/[^A-Za-z0-9+/=]/g, '');
        var output = '';

        for (var index = 0; index < input.length; index += 4) {
            var a = B64_CHARS.indexOf(input.charAt(index));
            var b = B64_CHARS.indexOf(input.charAt(index + 1));
            var c = B64_CHARS.indexOf(input.charAt(index + 2));
            var d = B64_CHARS.indexOf(input.charAt(index + 3));

            if (a < 0 || b < 0) return output;

            var block = (a << 18) | (b << 12) |
                ((c < 0 ? 0 : c) << 6) |
                (d < 0 ? 0 : d);

            output += String.fromCharCode((block >> 16) & 255);

            if (c >= 0) output += String.fromCharCode((block >> 8) & 255);
            if (d >= 0) output += String.fromCharCode(block & 255);
        }

        return output;
    }

    function cleanTitle(value) {
        return text(value)
            .replace(/^download\s+/i, '')
            .trim();
    }

    function kind(title, url) {
        // Short carousel titles often contain only the name and year. The
        // post URL still contains "season" or "series", so inspect both.
        var value = String(title || '') + ' ' + String(url || '');

        return /\b(series|season|episodes?|s\d{1,2}e\d{1,3}|tv[ -]?shows?)\b/i.test(value)
            ? 'series'
            : 'movie';
    }

    function yearOf(title) {
        var match = title.match(/\b(19\d{2}|20\d{2})\b/);
        return match ? Number(match[1]) : undefined;
    }

    function fail(callback, error) {
        callback({
            success: false,
            errorCode: 'UNKNOWN_ERROR',
            message: String(
                error && error.message ? error.message : error
            )
        });
    }

    // =====================================
    // HOME LISTINGS
    // =====================================

    function listingGrid(html) {
        // Category pages contain the same featured carousel as the home page.
        // Parse only the real post grid; scanning the whole document duplicates
        // the carousel items in every home section.
        var gridPattern = /<div\b(?=[^>]*\bid=["']moviesGridMain["'])[^>]*>/i;
        var grid = gridPattern.exec(html);

        if (!grid) {
            throw new Error('Post grid not found; the site layout may have changed');
        }

        var start = grid.index + grid[0].length;
        var remainder = html.slice(start);
        var end = /<\/section\s*>|<nav\b[^>]*class=["'][^"']*pagination/i.exec(remainder);

        return remainder.slice(0, end ? end.index : remainder.length);
    }

    function listings(html) {
        var items = [];
        var seen = {};
        var grid = listingGrid(html);

        var anchors =
            grid.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];

        anchors.forEach(function (anchor) {
            var opening =
                (anchor.match(/^<a\b[^>]*>/i) || [])[0] || '';

            var href = absolute(attr(opening, 'href'));

            if (!isSourcePage(href) || seen[href]) {
                return;
            }

            var image =
                (anchor.match(/<img\b[^>]*>/i) || [])[0] || '';

            if (!image) return;

            var title = cleanTitle(
                attr(image, 'alt') || text(anchor)
            );

            var poster = absolute(
                attr(image, 'data-src') ||
                attr(image, 'data-lazy-src') ||
                attr(image, 'src')
            );

            if (!title || !poster) return;

            seen[href] = true;

            items.push(
                new MultimediaItem({
                    title: title,
                    url: href,
                    posterUrl: poster,
                    type: kind(title, href),
                    year: yearOf(title)
                })
            );
        });

        return items;
    }

    // The meta description is often cut mid-sentence ("... This Netflix").
    // The page's own SYNOPSIS/PLOT paragraph is the real, complete synopsis.
    function synopsis(html) {
        var text = String(html || '');

        var headings = [
            /(?:SYNOPSIS\s*\/\s*PLOT|STORY\s*LINE|STORYLINE|SYNOPSIS|PLOT)\s*:?/i,
            /(?:Story|Synopsis)\s*:?/i
        ];

        for (var h = 0; h < headings.length; h++) {
            var mark = text.search(headings[h]);

            if (mark < 0) continue;

            var tail = text.slice(mark, mark + 2400);
            var paragraphs = tail.match(/<p\b[^>]*>([\s\S]{40,700}?)<\/p>/gi) || [];

            for (var p = 0; p < paragraphs.length; p++) {
                var clean = decode(paragraphs[p].replace(/<[^>]+>/g, ' '))
                    .replace(/\s+/g, ' ')
                    .trim();

                if (
                    clean.length >= 60 &&
                    !/download|screenshot|password|join us|telegram/i.test(clean) &&
                    !/^\*\*|^\u2705/.test(clean)
                ) {
                    return clean;
                }
            }
        }

        return '';
    }

    function meta(html, key) {
        var tags = html.match(/<meta\b[^>]*>/gi) || [];

        for (var i = 0; i < tags.length; i++) {
            var name =
                attr(tags[i], 'property') ||
                attr(tags[i], 'name');

            if (name.toLowerCase() === key.toLowerCase()) {
                return attr(tags[i], 'content');
            }
        }

        return '';
    }

    // =====================================
    // SEARCH HELPERS
    // =====================================

    // A pasted post link is not a search term. Recognise it and answer with
    // that post itself instead of asking the site to search for a URL.
    function postFromUrl(value) {
        var link = decode(String(value || '')).trim();

        if (!/^https?:\/\//i.test(link)) return '';

        var host = hostOf(link);
        if (!/vegamovie[sz]|vglist/i.test(host) && !isKnownHost(link)) return '';

        link = absolute(link).split('#')[0].split('?')[0];

        // Post permalinks are one path segment; ignore home/category pages.
        var path = link.replace(/^https?:\/\/[^/]+/i, '');

        if (path.length < 6 || /^\/(?:category|tag|web-series|movies-by|movies|anime|page|wp-)/i.test(path)) {
            return '';
        }

        return link;
    }

    // Build the same item shape the rest of the plugin returns for one post.
    async function itemFromUrl(url) {
        // absolute() points site links at the configured baseUrl, which is the
        // portal. Move the post path onto the resolved content origin first,
        // otherwise the portal's own "Welcome to Vegamovies" page comes back.
        var root = await ensureSite();
        var path = url.replace(/^https?:\/\/[^/]+/i, '');

        if (root && url.indexOf(root) !== 0) url = root + path;

        var html = await get(url);

        if (!/<h1\b[^>]*>[\s\S]{3,}?<\/h1>/i.test(html)) {
            var moved = siteRoot();

            if (moved && url.indexOf(moved) !== 0) {
                url = moved + path;
                html = await get(url);
            }
        }

        if (!/<h1\b/i.test(html)) throw new Error('Post could not be read');

        return itemFromHtml(html, url);
    }

    async function searchItems(term, pageNumber) {
        var root = await ensureSite();
        var url =
            root +
            '/ts-search.php?q=' +
            encodeURIComponent(term) +
            '&page=' +
            pageNumber;

        var response = JSON.parse(await get(url));

        if (!response || !Array.isArray(response.hits)) {
            throw new Error('Unexpected search response');
        }

        var seen = {};

        return response.hits
            .map(function (hit) {
                var document =
                    hit && hit.document
                        ? hit.document
                        : {};

                var href = absolute(document.permalink || '');
            var searchRoot = siteRoot();

            if (href.indexOf(base()) === 0 && searchRoot !== base()) {
                href = href.replace(/^https?:\/\/[^/]+/i, searchRoot);
            }
                var title = cleanTitle(document.post_title || '');

                var poster = absolute(
                    document.post_thumbnail ||
                    '/wp-content/themes/vegamoviesofficial/images/default-poster.jpg'
                );

                if (!isSourcePage(href) || !title || seen[href]) {
                    return null;
                }

                seen[href] = true;

                return new MultimediaItem({
                    title: title,
                    url: href,
                    posterUrl: poster,
                    type: kind(title, href),
                    year: yearOf(title)
                });
            })
            .filter(function (item) {
                return item !== null;
            });
    }

    // =====================================
    // HOME
    // =====================================

    async function getHome(callback) {
        var sections = [
            { name: 'Latest Release', path: '/' },
            { name: 'Netflix', path: '/web-series/netflix/' },
            {
                name: 'Amazon Prime',
                path: '/web-series/amazon-prime-video/'
            },
            {
                name: 'Disney Hotstar',
                path: '/web-series/disney-plus-hotstar/'
            }
        ];

        try {
            var root = await ensureSite();

            var results = await Promise.all(
                sections.map(async function (section) {
                    try {
                        var items = listings(
                            await get(root + section.path)
                        );

                        return { items: items, error: null };
                    } catch (error) {
                        console.error(
                            'Home section ' +
                            section.name +
                            ': ' +
                            String(error)
                        );

                        return { items: [], error: error };
                    }
                })
            );

            var hasItems = results.some(function (result) {
                return result.items.length > 0;
            });

            if (!hasItems) {
                var firstError = results.find(function (result) {
                    return result.error;
                });

                throw firstError && firstError.error
                    ? firstError.error
                    : new Error('No home items found');
            }

            var data = {};

            sections.forEach(function (section, index) {
                // Empty sections create blank rows in the app, so omit them.
                if (results[index].items.length) {
                    data[section.name] = results[index].items;
                }
            });

            callback({
                success: true,
                data: data
            });
        } catch (error) {
            fail(callback, error);
        }
    }

    // =====================================
    // SEARCH
    // =====================================

    async function search(query, page, callback) {
        if (typeof page === 'function') {
            callback = page;
            page = 1;
        }

        try {
            var term = String(query || '').trim();

            if (!term) {
                return callback({
                    success: true,
                    data: []
                });
            }

            // Pasting a post link should open that post, not search for it.
            var direct = postFromUrl(term);

            if (direct) {
                var single = await itemFromUrl(direct);

                return callback({
                    success: true,
                    data: single ? [single] : []
                });
            }

            var pageNumber = Math.max(
                1,
                parseInt(page, 10) || 1
            );

            callback({
                success: true,
                data: await searchItems(term, pageNumber)
            });
        } catch (error) {
            fail(callback, error);
        }
    }

    // =====================================
    // SERIES EPISODES
    // =====================================

    async function seriesEpisodes(html, seriesUrl) {
        var titleTag = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1\s*>/i) || [])[0] || '';
        var fallbackSeasonMatch = text(titleTag).match(/\bseason\s*(\d+)\b|\bs0*(\d+)/i);
        var fallbackSeason = fallbackSeasonMatch ? Number(fallbackSeasonMatch[1] || fallbackSeasonMatch[2]) : 1;
        var heads = [], re = /<h[2-6]\b[^>]*>[\s\S]*?<\/h[2-6]\s*>/gi, m;
        while ((m = re.exec(html)) !== null) heads.push({ start: m.index, end: re.lastIndex, label: text(m[0]) });
        var groups = [];
        heads.forEach(function (h, i) {
            var q = h.label.match(/\b(720p|1080p|1440p|2160p|2k|4k)\b/i);
            if (!q) return;
            var sm = h.label.match(/\bseason\s*(\d+)\b|\bs0*(\d+)/i);
            var season = sm ? Number(sm[1] || sm[2]) : fallbackSeason;
            var range = h.label.match(/(?:episodes?\s*[.:]?\s*|\bs\d+\s*\.\s*e\s*)(\d+)\s*(?:[-–—+]|\bto\b)\s*(?:e(?:p(?:isode)?)?\s*)?(\d+)/i);
            var section = html.slice(h.end, i + 1 < heads.length ? heads[i + 1].start : html.length);
            var anchors = section.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];
            anchors.forEach(function (a) {
                var tag = (a.match(/^<a\b[^>]*>/i) || [])[0] || '';
                var link = pageUrl(attr(tag, 'href'), seriesUrl);
                if (!/^https:\/\/(?:www\.)?nexdrive\.[a-z.]+\//i.test(link)) return;
                var label = text(a);
                if (typeof label.normalize === 'function') label = label.normalize('NFKC');

                // Every index page is still read so the episode list stays
                // complete; the host restriction is applied in loadStreams.
                if (!/v\s*-?\s*cloud|g\s*-?\s*direct|batch\s*\/\s*zip|download\s*now|episode\s*links|single\s+episodes?|\bepisodes\b/i.test(label)) return;
                if (!groups.some(function (g) { return g.url === link; })) groups.push({ url: link, season: season, quality: q[1].toUpperCase(), start: range ? Number(range[1]) : 0, end: range ? Number(range[2]) : 0 });
            });
        });
        var pages = [];
        for (var start = 0; start < Math.min(groups.length, 24); start += 4) {
            var batch = await Promise.all(groups.slice(start, start + 4).map(async function (group) {
                try { return { group: group, html: await get(group.url) }; }
                catch (e) { console.error('Episode list request failed: ' + String(e)); return null; }
            }));
            pages = pages.concat(batch);
        }
        var entries = {};
        var seasonFiles = [];
        function add(group, first, last, links) {
            if (!first || !links.length) return;
            last = last || first;
            var key = group.season + ':' + first + ':' + last;
            if (!entries[key]) entries[key] = { season: group.season, first: first, last: last, links: [] };
            links.forEach(function (url) {
                if (!entries[key].links.some(function (e) { return e.url === url; })) entries[key].links.push({ url: url, quality: group.quality });
            });
        }
        pages.forEach(function (page) {
            if (!page) return;
            var episodeHeads = [], er = /<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi, match;
            while ((match = er.exec(page.html)) !== null) {
                var label = text(match[0]);
                var ep = label.match(/\bepisodes?\s*[.:]?\s*(\d+)(?:\s*(?:[-–—+]|\bto\b)\s*(?:ep?\s*)?(\d+))?/i);
                if (ep) episodeHeads.push({ start: match.index, end: er.lastIndex, first: Number(ep[1]), last: ep[2] ? Number(ep[2]) : Number(ep[1]) });
            }
            if (!episodeHeads.length) {
                // A single file may contain a range of episodes; list it as a pack,
                // not as individual playable episodes.
                if (page.group.start) {
                    add(page.group, page.group.start, page.group.end, [page.group.url]);
                } else {
                    // When the site offers a season file without individual episode
                    // headings, keep the season file as one item, not fake episodes.
                    var hasHost = extractLinks(page.html, page.group.url).some(function (link) {
                        return isVCloud(link) || isHCloud(link) || isFastDl(link) || isFilepress(link) || isVDrive(link);
                    });
                    var pageTitle = text((page.html.match(/<title\b[^>]*>[\s\S]*?<\/title\s*>/i) || [])[0] || '');
                    if (hasHost && /\b(?:season\s*\d+|s0*\d+)\b/i.test(pageTitle)) seasonFiles.push(page.group);
                }
                return;
            }
            episodeHeads.forEach(function (ep, i) {
                var end = i + 1 < episodeHeads.length ? episodeHeads[i + 1].start : page.html.length;
                var links = extractLinks(page.html.slice(ep.end, end), page.group.url).filter(function (url) {
                    return isVCloud(url) || isHCloud(url) || isFastDl(url) || isFilepress(url) || isVDrive(url);
                });
                add(page.group, ep.first, ep.last, links);
            });
        });
        if (!Object.keys(entries).length && seasonFiles.length) {
            seasonFiles.forEach(function (group) {
                add(group, 1, 1, [group.url]);
                entries[group.season + ':1:1'].seasonFile = true;
            });
        }
        return Object.keys(entries).map(function (key) {
            var ep = entries[key];
            var name = ep.seasonFile ? 'Season ' + ep.season + ' (single file)' : ep.first === ep.last ? 'Episode ' + ep.first : 'Episodes ' + ep.first + '–' + ep.last + ' (combined file)';
            var episodeUrl = seriesUrl.split('#')[0] + '#skyepisode=' + encodeURIComponent(JSON.stringify(ep.links));

            // Always retain every host and quality. Never reduce an episode to
            // its first FastDL link: doing so discards 1080P/4K alternatives.
            return new Episode({
                name: name,
                url: episodeUrl,
                season: ep.season,
                episode: ep.first
            });
        }).sort(function (a, b) { return a.season - b.season || a.episode - b.episode; });
    }

    // =====================================
    // MOVIE / SERIES DETAILS
    // =====================================

    async function load(url, callback) {
        try {
            await ensureSite();
            url = normalizeVegaUrl(url);

            if (!isSourcePage(url)) {
                throw new Error('Not a page on the configured site');
            }

            var html = await get(url);

            // The portal host answers with a redirect stub instead of the
            // post. Re-point at the resolved content host and fetch again.
            var moved = siteRoot();
            var isStub = /http-equiv=["']refresh["']/i.test(html) ||
                !/<h1\b/i.test(html);

            if (isStub && moved && url.indexOf(moved) !== 0) {
                url = url.replace(/^https?:\/\/[^/]+/i, moved);
                html = await get(url);
            }

            callback({
                success: true,
                data: await itemFromHtml(html, url)
            });
        } catch (error) {
            fail(callback, error);
        }
    }

    // Shared post -> MultimediaItem mapping. Used by load() and by search()
    // when the query is itself a post link.
    async function itemFromHtml(html, url) {
        {
            var heading =
                (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i) || [])[0];

            var title = cleanTitle(
                heading || meta(html, 'og:title')
            );

            if (!title) {
                throw new Error('Could not find title');
            }

            var imageTag =
                (html.match(/<meta\b(?=[^>]*\bitemprop=["']image["'])[^>]*>/i) || [])[0];

            var rawImage = attr(imageTag, 'content') || meta(html, 'og:image');

            // og:image points at the site's proxy sprite, which keeps the real
            // artwork in its `u` parameter. Decode that instead of loading a
            // WebP proxy the image loader rejects.
            var originalPoster = directImageUrl(rawImage);

            if (originalPoster === absolute(rawImage)) {
                var stripped = decode(rawImage).split('?')[0];

                if (/\.webp$/i.test(stripped)) originalPoster = stripped;
            }

            var poster = tmdbSize(originalPoster, 'w500');
            var banner = tmdbSize(originalPoster, 'w1280');

            var itemType = kind(title, url);
            var episodes = itemType === 'movie'
                ? [
                    new Episode({
                        name: 'Full Movie',
                        url: url,
                        season: 1,
                        episode: 1
                    })
                ]
                : await seriesEpisodes(html, url);

            var item = new MultimediaItem({
                title: title,
                url: url,
                posterUrl: poster,
                bannerUrl: banner,
                type: itemType,
                year: yearOf(title),
                description:
                    synopsis(html) ||
                    meta(html, 'og:description') ||
                    meta(html, 'description'),
                episodes: episodes
            });

            return item;
        }
    }

    // =====================================
    // STREAM HELPERS
    // =====================================

    function mediaUrl(url) {
        if (/^https?:\/\/(?:www\.)?megaup\.net\//i.test(url)) {
            return false;
        }

        return (
            /^https?:\/\/[^\s]+\.(?:mp4|m3u8|mkv)(?:[?#].*)?$/i.test(url) ||
            /^https:\/\/pub-[a-f0-9]{32}\.r2\.dev\//i.test(url) ||
            /^https:\/\/(?:[A-Za-z0-9-]+\.)+(?:googleusercontent|googlevideo)\.com\//i.test(url) ||
            /^https:\/\/pixeldrain\.dev\/api\/file\/[A-Za-z0-9]+/i.test(url) ||
            /^https:\/\/download\.[^/]+\//i.test(url) ||
            /^https:\/\/\d+\.\d+\.\d+\.\d+\//i.test(url) ||
            /[?&](?:token|key|sig)=/i.test(url) && /\.(?:mkv|mp4|m3u8)/i.test(url)
        );
    }

    function pageUrl(raw, page) {
        raw = decode(raw || '').trim();

        if (/^https?:\/\//i.test(raw)) {
            return raw;
        }

        if (raw.indexOf('//') === 0) {
            return 'https:' + raw;
        }

        var origin =
            (page.match(/^https?:\/\/[^/]+/i) || [])[0] || base();

        if (raw.charAt(0) === '/') {
            return origin + raw;
        }

        return '';
    }

    function extractLinks(html, page) {
        var tags =
            html.match(/<(?:a|source|video)\b[^>]*>/gi) || [];

        return tags
            .map(function (tag) {
                return pageUrl(
                    attr(tag, 'href') || attr(tag, 'src'),
                    page
                );
            })
            .filter(Boolean);
    }

    // Hosts rotate between .beer / .my / .cv and similar TLDs, so match the
    // domain family rather than one exact suffix.
    function isVCloud(url) {
        return /^https:\/\/(?:www\.)?vcloud\.[a-z.]+\//i.test(url || '');
    }

    function isHCloud(url) {
        return /^https:\/\/(?:www\.)?hubcloud\.[a-z.]+\//i.test(url || '');
    }

    function isFastDl(url) {
        return /^https:\/\/(?:www\.)?fastdl\.[a-z.]+\/(?:embed\?download=[A-Za-z0-9_-]+|dl\.php\?link=https(?:%3A|:))/i.test(url || '');
    }

    function fastDlRedirect(html) {
        var match = String(html || '').match(
            /\bvar\s+reurl\s*=\s*["'](https:\/\/fastdl\.[a-z.]+\/dl\.php\?link=[^"']+)["']/i
        );

        return match ? decode(match[1]).trim() : '';
    }

    function isFilepress(url) {
        return /^https:\/\/(?:filebee\.[a-z.]+|(?:new\d+\.)?filepress\.[a-z0-9.-]+)\/file\/[a-f0-9]{24}\/?/i.test(url || '');
    }

    async function postJson(url, body, referer, extraHeaders) {
        var headers = {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'application/json',
            'Content-Type': 'application/json'
        };

        if (referer) headers.Referer = referer;

        Object.keys(extraHeaders || {}).forEach(function (key) {
            headers[key] = extraHeaders[key];
        });

        var response = await safePost(
            url,
            headers,
            JSON.stringify(body)
        );

        if (
            !response ||
            (response.status && (response.status < 200 || response.status >= 400))
        ) {
            throw new Error('POST request failed: ' + (response && response.status));
        }

        return JSON.parse(String(response.body || ''));
    }

    async function resolveDotFlix(shareUrl) {
        var html = await get(shareUrl);
        var codeMatch = html.match(
            /var\s+obfuscatedCode\s*=\s*btoa\(\s*["']([^"']+)["']\s*\)/i
        );
        var endpointMatch = html.match(
            /fetch\(\s*["'](https:\/\/[^"']+\/api\/extract-download)["']/i
        );

        if (!codeMatch || !endpointMatch) {
            // Fall back to a direct link on the share page, if it exposes one.
            var direct = html.match(/href=["'](https:\/\/[^"']+?)["']/i);

            if (direct) {
                var candidate = decode(direct[1]);

                if (mediaUrl(candidate)) return candidate;
            }

            throw new Error('Instant download page format changed');
        }

        var requestId = Math.random().toString(36).substring(2, 15);
        var timestamp = Date.now();
        var obfuscated = base64Encode(codeMatch[1])
            .split('')
            .reverse()
            .join('');
        var origin = (shareUrl.match(/^https?:\/\/[^/]+/i) || [])[0];

        var result = await postJson(
            endpointMatch[1],
            {
                requestId: requestId,
                timestamp: timestamp,
                data: obfuscated
            },
            shareUrl,
            {
                'X-Request-ID': requestId,
                'X-Timestamp': String(timestamp),
                'Origin': origin
            }
        );

        if (
            !result ||
            result.success !== true ||
            !mediaUrl(result.downloadUrl)
        ) {
            throw new Error('Instant download did not return a playable URL');
        }

        return result.downloadUrl;
    }

    // =====================================
    // V-CLOUD SERVERS
    // =====================================
    // V-Cloud is HubCloud-based: the share page leads to a generate page that
    // lists the mirrors. Preference is 1) FSL, 2) FSLv2, 3) Pixel.

    function extractServerLinks(html) {
        var cloudPageSize = sizeFromHtml(html);
        var results = [];
        var seen = {};

        function push(label, url, server) {
            if (!url) return;
            url = decode(url).trim();
            if (server === 'pixel') {
                var pixelId = url.match(/^https?:\/\/pixeldrain\.dev\/u\/([A-Za-z0-9]+)\/?(?:[?#].*)?$/i);
                if (pixelId) url = 'https://pixeldrain.dev/api/file/' + pixelId[1];
            }
            if (!/^https?:\/\//i.test(url) || seen[url]) return;
            seen[url] = true;
            results.push({ label: label, url: url, server: server });
        }

        function attrUrl(id) {
            var pattern = new RegExp(
                '<a\\b[^>]*\\bid=["\']' + id + '["\'][^>]*>',
                'i'
            );

            var tag = (String(html).match(pattern) || [])[0];
            if (!tag) return '';

            return attr(tag, 'href');
        }

        // Prefer explicit server labels: current V-Cloud pages use R2.dev
        // URLs and may not use an id that identifies the server.
        var anchors = String(html || '').match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];
        anchors.forEach(function (anchor) {
            var opening = (anchor.match(/^<a\b[^>]*>/i) || [])[0] || '';
            var name = text(anchor);
            var href = attr(opening, 'href');
            if (/\bfsl\s*[- ]?v2\b/i.test(name)) push('FSLv2', href, 'fslv2');
            else if (/\bfsl\b/i.test(name)) push('FSL', href, 'fsl');
        });

        // 1. FSL Server — Cloudflare R2 signed file (id="fsl" or any R2 link).
        push('FSL', attrUrl('fsl'), 'fsl');

        var r2 = String(html).match(
            /href=["'](https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/i
        );
        if (r2) push('FSL', r2[1], 'fsl');

        // 2. FSLv2 Server — id="s3".
        push('FSLv2', attrUrl('s3'), 'fslv2');

        var fslv2 = String(html).match(
            /href=["'](https:\/\/[^"']*(?:fslv2|fsl-v2)[^"']*)["']/i
        );
        if (fslv2) push('FSLv2', fslv2[1], 'fslv2');

        // 3. Pixel Server — id="pixel", pixel.hubcloud, or the pxl assignment.
        push('Pixel', attrUrl('pixel'), 'pixel');

        var pixel = String(html).match(
            /href=["'](https:\/\/pixel\.[^"']+\?id=[^"']+)["']/i
        );
        if (pixel) push('Pixel', pixel[1], 'pixel');

        var pxlVar = String(html).match(
            /\b(?:var|let|const)\s+pxl\s*=\s*["'](https?:\/\/[^"']+)["']/i
        );
        if (pxlVar) {
            push('Pixel', pxlVar[1], 'pixel');
        }

        // Any remaining PixelServer host
        var anyPixel = String(html).match(
            /href=["'](https:\/\/[^"']*(?:pixel|pxl)[^"']*\/[^"']*)["']/i
        );
        // A generic pixel-looking anchor may be a placeholder or unrelated
        // page. Prefer an explicit assigned server; only use this as fallback.
        if (anyPixel && /pixel|pxl/i.test(hostOf(anyPixel[1])) &&
            !results.some(function (entry) { return entry.server === 'pixel'; })) {
            push('Pixel', anyPixel[1], 'pixel');
        }

        return { servers: results, size: cloudPageSize };
    }

    function cloudPageHtml(html, page) {
        // The generate page is reachable through a signed link or an id.
        var tag = (String(html).match(/<a\b[^>]*\bid=["']download["'][^>]*>/i) || [])[0];

        if (tag) {
            var href = attr(tag, 'href');
            if (/^https?:\/\//i.test(href)) return href;
            if (href) return pageUrl(href, page);
        }

        var generate = String(html).match(
            /https?:\/\/gamerxyt\.com\/hubcloud\.php\?[^"'\s<>]+/i
        );
        if (generate) return generate[0];

        var relative = String(html).match(
            /hubcloud\.php\?host=[^"'\s<>]+/i
        );
        if (relative) return pageUrl(relative[0], page);

        return '';
    }

    // Buzz share pages are HTML, not video streams. Only emit a direct
    // HTTPS video URL explicitly exposed by the page; never emit the share
    // page itself or attempt to bypass an interactive security challenge.
    async function resolveHCloudBuzz(html) {
        var anchors = String(html || '').match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];
        var urls = [];
        anchors.forEach(function (a) {
            if (!/\bbuzz\s+server\b/i.test(text(a))) return;
            var tag = (a.match(/^<a\b[^>]*>/i) || [])[0] || '';
            var href = attr(tag, 'href');
            if (/^https:\/\/(?:www\.)?fuckingfast\.net\/[A-Za-z0-9_-]+\/?$/i.test(href) && urls.indexOf(href) < 0) urls.push(href);
        });
        var results = await Promise.all(urls.slice(0, 2).map(async function (url) {
            try {
                var response = await withTimeout(safeGet(url, { 'Accept': 'text/html,application/xhtml+xml' }), 12000, 'Buzz request timed out');
                if (!response || (response.status && (response.status < 200 || response.status >= 300))) return null;
                var body = String(response.body || '');
                var match = body.match(/window\.open\s*\(\s*["'](https:\/\/[^"'\s<>]+)["']/i) ||
                    body.match(/<(?:source|video)\b[^>]*\bsrc=["'](https:\/\/[^"'\s<>]+)["']/i);
                if (!match) return null;
                var direct = decode(match[1]);
                // Only file endpoints on this host family, not redirects or ads.
                if (!/^https:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.net\/[^\s]+/i.test(direct)) return null;
                if (!/(?:\.(?:mp4|mkv|m3u8)(?:[?#]|$)|\/dl\/)/i.test(direct)) return null;
                return {label: 'Buzz', url: direct, server: 'buzz', referer: url};
            } catch (error) {
                console.error('H-Cloud Buzz unavailable: ' + String(error));
                return null;
            }
        }));
        return results.filter(function (item) { return !!item; });
    }

    async function resolveVCloud(pageUrlValue, quality, referer) {
        var page = pageUrlValue;
        var firstHtml = await safeGet(page, {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'text/html,application/xhtml+xml'
        });

        if (!firstHtml || (firstHtml.status && (firstHtml.status < 200 || firstHtml.status >= 300))) {
            throw new Error('V-Cloud HTTP ' + (firstHtml && firstHtml.status));
        }

        var html = String(firstHtml.body || '');
        var serverHtml = html;
        var size = sizeFromHtml(html);
        var streams = [];

        var direct = extractServerLinks(html);
        direct.servers.forEach(function (entry) {
            streams.push(entry);
        });
        if (!size && direct.size) size = direct.size;

        // Open the generate page when the share page has no mirrors yet.
        if (!streams.length) {
            var next = tokenPage(html, page) || cloudPageHtml(html, page);

            if (next) {
                var second = await safeGet(next, {
                    'User-Agent': 'Mozilla/5.0',
                    'Referer': page,
                    'Accept': 'text/html,application/xhtml+xml'
                });

                if (second && second.status >= 200 && second.status < 300) {
                    var secondHtml = String(second.body || '');
                    serverHtml = secondHtml;
                    var nested = extractServerLinks(secondHtml);

                    nested.servers.forEach(function (entry) {
                        streams.push(entry);
                    });

                    if (!size && nested.size) size = nested.size;
                    if (!size) size = sizeFromHtml(secondHtml);
                    if (nested.servers.length) page = next;
                }
            }
        }

        if (isHCloud(pageUrlValue)) {
            var buzz = await resolveHCloudBuzz(serverHtml);
            buzz.forEach(function (item) { streams.push(item); });
        }

        return {
            size: size || '',
            servers: streams,
            referer: page
        };
    }

    async function resolveFilepress(url) {
        var idMatch = String(url).match(/\/file\/([a-f0-9]{24})/i);
        if (!idMatch) throw new Error('Invalid FilePress URL');

        var id = idMatch[1];
        var origin = (url.match(/^https?:\/\/[^/]+/i) || [])[0];
        var hosts = ['https://new3.filepress.lat'];

        if (origin && hosts.indexOf(origin) < 0) hosts.push(origin);

        var lastError = null;

        for (var i = 0; i < hosts.length; i++) {
            try {
                var result = await postJson(
                    hosts[i] + '/api/file/downlaod/',
                    {
                        id: id,
                        method: 'dotFlixDownlaod',
                        captchaValue: null
                    },
                    hosts[i] + '/file/' + id
                );

                if (
                    result &&
                    result.status === true &&
                    /^https:\/\/[^/]+\/share\/[a-f0-9]+/i.test(String(result.data || ''))
                ) {
                    return await resolveDotFlix(result.data);
                }

                throw new Error(
                    result && result.statusText
                        ? result.statusText
                        : 'FilePress instant download unavailable'
                );
            } catch (error) {
                lastError = error;
            }
        }

        throw lastError || new Error('FilePress instant download failed');
    }

    function nextHost(url) {
        // Only V-Cloud and V-Drive are followed for playback. NexDrive is
        // never emitted as a stream; it is only an index page used while
        // discovering those two hosts.
        if (isVCloud(url)) return true;
        if (isHCloud(url)) return true;
        if (isVDrive(url)) return true;
        return /^https:\/\/(?:www\.)?nexdrive\.[a-z.]+\/genxfm\d+\/?(?:[?#].*)?$/i.test(url);
    }

    function withTimeout(promise, milliseconds, label) {
        return new Promise(function (resolve, reject) {
            var finished = false;
            var timer = setTimeout(function () {
                if (finished) return;
                finished = true;
                reject(new Error(label || 'Host request timed out'));
            }, milliseconds);

            promise.then(function (value) {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                resolve(value);
            }, function (error) {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    function qualityFrom(html, fallback) {
        var titleTag =
            (html.match(/<title\b[^>]*>[\s\S]*?<\/title>/i) || [])[0] || '';

        var match = text(titleTag).match(
            /\b(2160p|1080p|1440p|720p|480p|4k|2k)\b/i
        );

        return match
            ? match[1].toUpperCase()
            : (fallback || 'Auto');
    }

    function tokenPage(html, page) {
        var match = html.match(
            /atob\s*\(\s*atob\s*\(\s*["']([A-Za-z0-9+/=]+)["']\s*\)\s*\)/i
        );

        // Newer pages decode a single layer instead of two.
        if (!match) {
            match = html.match(
                /atob\s*\(\s*["']([A-Za-z0-9+/=]{24,})["']\s*\)/i
            );
        }

        if (!match) return '';

        try {
            var decodedUrl = base64Decode(match[1]);
            if (!/^https?:\/\//i.test(decodedUrl)) decodedUrl = base64Decode(decodedUrl);

            var cleanPage = page
                .split('?')[0]
                .split('#')[0];

            return decodedUrl.indexOf(cleanPage + '?token=') === 0
                ? decodedUrl
                : '';
        } catch (error) {
            return '';
        }
    }

    // =====================================
    // SIZE / QUALITY LABELS
    // =====================================
    // StreamResult has no size field, so the size is part of the label the
    // app shows on each source row, for V-Cloud and V-Drive alike.

    function sizeFromText(value) {
        var match = String(value || '').match(
            /(\d+(?:\.\d+)?)\s*([KMGT]i?B)\b/i
        );

        if (!match) return '';

        var unit = match[2].toUpperCase().charAt(0) + 'B';
        return match[1] + ' ' + unit;
    }

    function sizeFromBytes(bytes) {
        var value = Number(bytes);
        if (!value || value < 1024) return '';

        var units = ['B', 'KB', 'MB', 'GB', 'TB'];
        var index = 0;

        while (value >= 1024 && index < units.length - 1) {
            value = value / 1024;
            index += 1;
        }

        return (value >= 100 ? value.toFixed(0) : value.toFixed(2)) + ' ' + units[index];
    }

    // V-Cloud and HubCloud-style pages print the size in the page title or
    // the file card: "... - Size 2.05 GB".
    function sizeFromHtml(html) {
        var plainSize = text(html).match(/\bSize\s*[:–-]?\s*(\d+(?:\.\d+)?\s*[KMGT]i?B)\b/i);
        if (plainSize) return sizeFromText(plainSize[1]);

        var patterns = [
            /Size\s*[:–-]?\s*(\d+(?:\.\d+)?\s*[KMGT]i?B)/i,
            /File Size[\s\S]{1,120}?>\s*(\d+(?:\.\d+)?\s*[KMGT]i?B)\s*</i,
            /<title>([\s\S]{0,300}?<\/title)/i
        ];

        for (var index = 0; index < patterns.length; index++) {
            var match = String(html || '').match(patterns[index]);

            if (match) {
                var size = sizeFromText(match[1]);
                if (size) return size;
            }
        }

        return '';
    }

    function labelWithSize(name, size) {
        return size ? name + ' \u2022 ' + size : name;
    }

    function qualityRank(stream) {
        var label = String(stream.source || '').toUpperCase();

        if (label.indexOf('2160P') >= 0 || label.indexOf('4K') >= 0) return 2160;
        if (label.indexOf('1440P') >= 0 || label.indexOf('2K') >= 0) return 1440;
        if (label.indexOf('1080P') >= 0) return 1080;
        if (label.indexOf('720P') >= 0) return 720;
        if (label.indexOf('480P') >= 0) return 480;

        return 0;
    }

    // Server preference inside one quality:
    // 1. FSL  2. FSLv2  3. Pixel
    function serverRank(stream) {
        var label = String(stream.source || '').toUpperCase();

        if (/\bFSL\b/.test(label) && label.indexOf('FSLV2') < 0) return 1;
        if (label.indexOf('FSLV2') >= 0 || label.indexOf('FSL V2') >= 0) return 2;
        if (label.indexOf('PIXEL') >= 0) return 3;

        return 9;
    }

    // Vega Drive share pages require a session and prepare a short-lived URL.
    function isVDrive(url) {
        return /^https:\/\/one\.vegadrive\.[a-z.]+\/s\/[A-Za-z0-9_-]+\/?(?:\?.*)?$/i.test(url || '');
    }

    async function resolveVDrive(shareUrl) {
        var match = String(shareUrl).match(/^https:\/\/one\.vegadrive\.(?:me|app)\/s\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/i);
        if (!match) throw new Error('Unsupported V-Drive share URL');
        var id = match[1];
        var root = 'https://one.vegadrive.me';
        var jar = {};

        async function request(url, referer, accept) {
            var headers = { 'User-Agent': 'Mozilla/5.0', 'Accept': accept || 'text/html,application/xhtml+xml' };
            if (referer) headers.Referer = referer;
            var cookies = Object.keys(jar).map(function (key) { return key + '=' + jar[key]; }).join('; ');
            if (cookies) headers.Cookie = cookies;
            var response = await safeGet(url, headers);
            if (!response || (response.status && (response.status < 200 || response.status >= 400))) {
                throw new Error('V-Drive HTTP ' + (response && response.status));
            }
            var all = response.headers || {};
            var cookieValue = all['set-cookie'] || all['Set-Cookie'] || all['set-Cookie'];
            if (cookieValue) {
                var list = Array.isArray(cookieValue) ? cookieValue : String(cookieValue).split(/,(?=\s*[^;,\s=]+\s*=)/);
                list.forEach(function (c) {
                    var first = String(c).split(';')[0];
                    var equal = first.indexOf('=');
                    if (equal > 0) jar[first.slice(0, equal).trim()] = first.slice(equal + 1).trim();
                });
            }
            return String(response.body || '');
        }

        var share = root + '/s/' + id;
        var intermediate = root + '/d/' + id + '/skydrop';

        // Both pages only establish the session and share the same cookie jar,
        // so fetch them together instead of one after the other. The share
        // page also prints the file size, which is used for the label.
        var pages = await Promise.all([
            request(share).catch(function () { return ''; }),
            request(intermediate, share).catch(function () { return ''; })
        ]);
        var shareHtml = pages[0] || '';

        // Vega Drive exposes the prepared link through download-link. It may
        // answer 202 {"ready":false,"retry_after_ms":N} while preparing.
        var fetchLink = root + '/download-link/' + id + '/skydrop';

        for (var attempt = 0; attempt < 4; attempt++) {
            var data;

            try {
                data = JSON.parse(await request(fetchLink, intermediate, 'application/json'));
            } catch (error) {
                if (/HTTP 40[13]/.test(String(error))) {
                    try {
                        await request(root + '/__vega_bridge/prepare/' + id + '?provider=skydrop', intermediate, 'application/json');
                    } catch (ignored) { }
                    data = JSON.parse(await request(fetchLink, intermediate, 'application/json'));
                } else {
                    throw error;
                }
            }

            if (data && data.ready === true && typeof data.download_url === 'string') {
                // Accept Google's download/content hosts, which Vega Drive serves.
                if (!/^https:\/\/(?:[A-Za-z0-9-]+\.)*(?:googleusercontent|googlevideo)\.com(?::443)?\//i.test(data.download_url)) {
                    throw new Error('Unexpected V-Drive download host');
                }

                // The share page already shows "📦 443.27 MB"; fall back to
                // the metadata endpoint only when that text is absent.
                var size = sizeFromText(shareHtml);

                if (!size) {
                    try {
                        var meta = JSON.parse(
                            await request(root + '/api/file/' + id, null, 'application/json')
                        );
                        size = sizeFromBytes(meta && meta.size) ||
                            sizeFromText(meta && meta.name);
                    } catch (ignored) { }
                }

                return { url: data.download_url, size: size };
            }

            if (attempt < 3) {
                var wait = Number(data && data.retry_after_ms) || 1200;
                await new Promise(function (resolve) {
                    setTimeout(resolve, Math.min(wait, 3000));
                });
            }
        }

        throw new Error('V-Drive link not ready');
    }

    // =====================================
    // LOAD STREAMS
    // =====================================

    async function loadStreams(url, callback) {
        try {
            await ensureSite();
            url = normalizeVegaUrl(url);

            var marker = '#skyepisode=';
            var markerIndex = url.indexOf(marker);
            var episodeLinks = null;

            if (markerIndex >= 0) {
                episodeLinks = JSON.parse(
                    decodeURIComponent(url.slice(markerIndex + marker.length))
                );

                url = url.slice(0, markerIndex);

                if (!isSourcePage(url) || !Array.isArray(episodeLinks)) {
                    throw new Error('Invalid episode data');
                }
            }

            if (!episodeLinks && mediaUrl(url)) {
                return callback({
                    success: true,
                    data: [
                        new StreamResult({
                            url: url,
                            source: 'Direct',
                            quality: 'Auto'
                        })
                    ]
                });
            }

            if (!isSourcePage(url) && !nextHost(url) && !isVDrive(url)) {
                throw new Error('Unsupported page URL');
            }

            var seenPages = {};
            var seenStreams = {};
            var found = [];
            var failures = 0;
            var vdriveCandidates = [];

            async function scan(page, depth, quality) {
                if (seenPages[page] || depth > 3) {
                    return;
                }

                seenPages[page] = true;

                // HubCloud reached through a movie's index must use the same
                // server-aware resolver as an episode, not generic V-Cloud
                // scanning (which mislabels the results).
                if (isHCloud(page)) {
                    try {
                        var hub = await withTimeout(resolveVCloud(page, quality, page), 75000, 'H-Direct request timed out');
                        hub.servers.forEach(function (server) {
                            if (seenStreams[server.url]) return;
                            seenStreams[server.url] = true;
                            found.push(new StreamResult({
                                url: server.url,
                                source: labelWithSize('H-Direct / ' + server.label + ' (' + quality + ')', hub.size),
                                quality: quality,
                                headers: { Referer: server.referer || hub.referer }
                            }));
                        });
                        if (!hub.servers.length) failures++;
                    } catch (error) {
                        failures++;
                        console.error('H-Direct resolution failed: ' + String(error));
                    }
                    return;
                }

                if (isFilepress(page)) {
                    try {
                        var filepressVideo = await resolveFilepress(page);

                        if (!seenStreams[filepressVideo]) {
                            seenStreams[filepressVideo] = true;
                            found.push(
                                new StreamResult({
                                    url: filepressVideo,
                                    source: 'FilePress / Instant (' + quality + ')',
                                    quality: quality,
                                    headers: { Referer: page }
                                })
                            );
                        }
                    } catch (error) {
                        failures++;
                        console.error('FilePress instant download failed: ' + String(error));
                    }

                    return;
                }

                var html;

                try {
                    html = await get(page);
                } catch (error) {
                    failures++;

                    var host =
                        (page.match(/^https?:\/\/([^/]+)/i) || [])[1];

                    console.error(
                        'Host request failed: ' +
                        (host || 'unknown host') +
                        ', step=' + depth +
                        ', error=' + String(error)
                    );

                    return;
                }

                // A series post links to multiple episodes. Scanning it as a
                // movie mixes different episodes into one stream list.
                if (depth === 0 && !episodeLinks && isSourcePage(page)) {
                    var heading = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i) || [])[0] || '';
                    if (heading && kind(cleanTitle(heading), page) === 'series') {
                        throw new Error('This is a series page. Run load first, then call loadStreams with the URL of the episode you want.');
                    }
                }

                quality = qualityFrom(html, quality);

                var links = extractLinks(html, page);
                var next = [];
                var pixelCandidates = [];
                // Only explicit V-Drive download buttons, not arbitrary navigation links.
                var vdriveButtons = (html.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || []).filter(function (anchor) {
                    return /v\s*-?\s*drive/i.test(text(anchor));
                }).map(function (anchor) {
                    var tag = (anchor.match(/^<a\b[^>]*>/i) || [])[0] || '';
                    return pageUrl(attr(tag, 'href'), page);
                });

                if (isVCloud(page)) {
                    var tokenUrl = tokenPage(html, page);

                    if (tokenUrl) {
                        links.push(tokenUrl);
                    }

                    // Some V-Cloud pages replace a placeholder PixelServer href using
                    // `var pxl = "..."; document.getElementById("pxl-1").href = pxl;`.
                    // Read only this constrained pattern; never execute remote scripts.
                    if (/document\.getElementById\s*\(\s*["']pxl-1["']\s*\)\s*\.href\s*=\s*pxl\s*;/i.test(html)) {
                        var pixelAssignment = html.match(/\b(?:var|let|const)\s+pxl\s*=\s*["'](https:\/\/pixeldrain\.dev\/u\/[A-Za-z0-9]+\/?)["']/i);
                        if (pixelAssignment) links.push(pixelAssignment[1]);
                    }
                }

                // FastDL embeds use a JavaScript redirect rather than an anchor.
                // Read the constrained reurl assignment; never execute page scripts.
                if (isFastDl(page)) {
                    var fastDlPage = fastDlRedirect(html);
                    if (fastDlPage) links.push(fastDlPage);
                }

                links.forEach(function (link) {
                    if (mediaUrl(link) && !seenStreams[link]) {
                        seenStreams[link] = true;

                        var serverLabel = 'Direct';
                        if (isVCloud(page)) {
                            var identified = extractServerLinks(html).servers.filter(function (server) {
                                return server.url === link;
                            })[0];
                            if (identified) serverLabel = identified.label;
                        }
                        found.push(
                            new StreamResult({
                                url: link,
                                source: labelWithSize('V-Cloud / ' + serverLabel + ' (' + quality + ')', sizeFromHtml(html)),
                                quality: quality,
                                headers: { Referer: page }
                            })
                        );
                    } else if (isVCloud(page) &&
                        /^https:\/\/pixeldrain\.dev\/u\/[A-Za-z0-9]+\/?(?:[?#].*)?$/i.test(link)) {
                        var pixelId = link.match(/^https:\/\/pixeldrain\.dev\/u\/([A-Za-z0-9]+)/i)[1];
                        if (pixelCandidates.indexOf(pixelId) < 0) pixelCandidates.push(pixelId);
                    } else if (isVDrive(link) && vdriveButtons.indexOf(link) >= 0) {
                        if (!vdriveCandidates.some(function (entry) { return entry.url === link; })) {
                            vdriveCandidates.push({ url: link, quality: quality });
                        }
                    } else if (
                        depth < 3 &&
                        nextHost(link) &&
                        !seenPages[link] &&
                        next.indexOf(link) < 0
                    ) {
                        next.push(link);
                    }
                });

                // V-Cloud pages can contain unrelated or dead PixelServer links.
                // Validate each file using its small metadata response, never the video body.
                await Promise.all(pixelCandidates.slice(0, 8).map(async function (id) {
                    try {
                        var infoUrl = 'https://pixeldrain.dev/api/file/' + id + '/info';
                        var response = await safeGet(infoUrl, { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' });
                        if (!response || response.status < 200 || response.status >= 300) return;
                        var info = JSON.parse(String(response.body || ''));
                        if (!info || info.success !== true || info.can_download === false ||
                            !/^video\//i.test(String(info.mime_type || ''))) return;
                        var pixelVideo = 'https://pixeldrain.dev/api/file/' + id;
                        if (!seenStreams[pixelVideo]) {
                            seenStreams[pixelVideo] = true;
                            found.push(new StreamResult({
                                url: pixelVideo,
                                source: labelWithSize(
                                    'V-Cloud / Pixel (' + quality + ')',
                                    sizeFromBytes(info && (info.size || info.file_size))
                                ),
                                quality: quality
                            }));
                        }
                    } catch (error) {
                        console.error('PixelServer metadata check failed: ' + String(error));
                    }
                }));

                var limited = next.slice(0, 8);

                for (var i = 0; i < limited.length; i += 2) {
                    await Promise.all(
                        limited.slice(i, i + 2).map(function (link) {
                            return scan(link, depth + 1, quality);
                        })
                    );
                }
            }

            // Resolve V-Drive shares in parallel; each prepares a short-lived
            // Google URL. Failures never discard streams from other hosts.
            var vdriveHandled = false;

            async function addVDriveStreams(entries) {
                if (!entries || !entries.length) return;

                await Promise.all(entries.map(async function (entry) {
                    try {
                        var resolved = await withTimeout(
                            resolveVDrive(entry.url),
                            18000,
                            'V-Drive request timed out'
                        );

                        var video = resolved && resolved.url ? resolved.url : resolved;

                        if (video && !seenStreams[video]) {
                            seenStreams[video] = true;
                            var label = String(entry.quality || 'Auto');
                            found.push(new StreamResult({
                                url: video,
                                source: labelWithSize('V-Drive (' + label + ')', resolved && resolved.size),
                                quality: label
                            }));
                        }
                    } catch (error) {
                        failures++;
                        console.error('V-Drive resolution failed: ' + String(error));
                    }
                }));
            }

            var initialQualityMatch = url.match(/[?&]quality=([^&]+)/i);
            var initialQuality = initialQualityMatch
                ? decodeURIComponent(initialQualityMatch[1])
                : 'Auto';

            if (episodeLinks) {
                // Keep up to three links per quality so a lower quality listed
                // first can never push the 1080P/4K alternatives out.
                var validLinks = [];
                var seenCandidates = {};

                episodeLinks.forEach(function (entry) {
                    if (!entry || !entry.url) return;

                    // Resolve V-Cloud, V-Drive and H-Cloud only.
                    // FilePress, FileBee, G-Direct/FastDL and redirect hops
                    // are ignored entirely.
                    if (!isVCloud(entry.url) && !isHCloud(entry.url) && !isVDrive(entry.url)) return;
                    if (!nextHost(entry.url) && !isVDrive(entry.url)) return;
                    if (seenCandidates[entry.url]) return;

                    var entryQuality = String(entry.quality || 'Auto');
                    var family = isVCloud(entry.url) ? 'vcloud' : isHCloud(entry.url) ? 'hcloud' : 'vdrive';
                    var sameQuality = validLinks.filter(function (item) {
                        return item.quality === entryQuality && item.family === family;
                    }).length;

                    if (sameQuality >= 3) return;

                    seenCandidates[entry.url] = true;
                    validLinks.push({ url: entry.url, quality: entryQuality, family: family });
                });

                validLinks.forEach(function (entry) {
                    if (isVDrive(entry.url)) vdriveCandidates.push(entry);
                });

                var hostLinks = validLinks.filter(function (entry) {
                    return !isVDrive(entry.url);
                });

                // Start V-Drive immediately so it prepares its link while the
                // V-Cloud pages are still being fetched.
                var vdriveEarly = addVDriveStreams(vdriveCandidates.slice(0, 4));

                // V-Cloud qualities are independent, so resolve them together.
                // A failed or slow host must not discard streams from others.
                await Promise.all(hostLinks.map(async function (entry) {
                    var quality = String(entry.quality || 'Auto');

                    try {
                        var cloudName = isHCloud(entry.url) ? 'H-Direct' : 'V-Cloud';
                        var cloud = await withTimeout(
                            resolveVCloud(entry.url, quality, url),
                            75000,
                            'V-Cloud request timed out'
                        );

                        if (!cloud.servers.length) {
                            failures++;
                            console.error(cloudName + ' page exposed no FSL/FSLv2/Pixel server');
                            return;
                        }

                        // Same size applies to every mirror of one file.
                        cloud.servers.forEach(function (server) {
                            var label = labelWithSize(
                                cloudName + ' / ' + server.label + ' (' + quality + ')',
                                cloud.size
                            );

                            if (seenStreams[server.url]) return;
                            seenStreams[server.url] = true;

                            found.push(new StreamResult({
                                url: server.url,
                                source: label,
                                quality: quality,
                                headers: { Referer: server.referer || cloud.referer }
                            }));
                        });
                    } catch (error) {
                        failures++;
                        console.error((isHCloud(entry.url) ? 'H-Cloud' : 'V-Cloud') + ' resolution failed: ' + String(error));
                    }
                }));

                await vdriveEarly;
                vdriveHandled = true;

            } else if (isVDrive(url)) {
                vdriveCandidates.push({ url: url, quality: 'Auto' });
            } else if (isVCloud(url) || isHCloud(url)) {
                var singleCloudName = isHCloud(url) ? 'H-Direct' : 'V-Cloud';
                // A single V-Cloud page: pull its FSL / FSLv2 / Pixel mirrors.
                try {
                    var single = await withTimeout(
                        resolveVCloud(url, initialQuality, url),
                        75000,
                        'V-Cloud request timed out'
                    );

                    single.servers.forEach(function (server) {
                        if (seenStreams[server.url]) return;
                        seenStreams[server.url] = true;

                        found.push(new StreamResult({
                            url: server.url,
                            source: labelWithSize(
                                singleCloudName + ' / ' + server.label + ' (' + initialQuality + ')',
                                single.size
                            ),
                            quality: initialQuality,
                            headers: { Referer: server.referer || single.referer }
                        }));
                    });

                    if (!single.servers.length) failures++;
                } catch (error) {
                    failures++;
                    console.error('V-Cloud resolution failed: ' + String(error));
                }
            } else {
                await withTimeout(
                    scan(url, 0, initialQuality),
                    75000,
                    'Host request timed out'
                ).catch(function (error) {
                    if (/^This is a series page\./.test(String(error && error.message || ''))) throw error;
                    failures++;
                    console.error('Host resolution failed: ' + String(error));
                });
            }

            // Resolve any remaining V-Drive links (single-file URLs, or links
            // discovered while scanning V-Cloud pages).
            if (!vdriveHandled && vdriveCandidates.length) {
                await addVDriveStreams(vdriveCandidates.slice(0, 4));
            }

            if (!found.length && failures) {
                return callback({
                    success: false,
                    errorCode: 'UNKNOWN_ERROR',
                    message:
                        'No playable V-Cloud, V-Drive or H-Cloud link could be ' +
                        'resolved for this episode. V-Cloud may be blocked ' +
                        'by Cloudflare on this network.'
                });
            }

            var sortedStreams = found
                .filter(function (stream) {
                    return qualityRank(stream) !== 480;
                })
                .sort(function (a, b) {
                    var rankA = qualityRank(a);
                    var rankB = qualityRank(b);

                    if (rankA === 0) {
                        return rankB === 0 ? 0 : 1;
                    }

                    if (rankB === 0) {
                        return -1;
                    }

                    if (rankA !== rankB) return rankA - rankB;

                    function hostRank(stream) {
                        var source = String(stream.source || '');
                        return /^V-Cloud\b/i.test(source) ? 0 : /^V-Drive\b/i.test(source) ? 1 : /^H-(?:Cloud|Direct)\b/i.test(source) ? 2 : 3;
                    }
                    var hostOrder = hostRank(a) - hostRank(b);
                    if (hostOrder) return hostOrder;
                    var orderA = serverRank(a);
                    var orderB = serverRank(b);

                    if (orderA !== orderB) return orderA - orderB;

                    // V-Drive is a separate host family; it follows V-Cloud.
                    var hostA = /^V-Drive\b/i.test(String(a.source || '')) ? 1 : 0;
                    var hostB = /^V-Drive\b/i.test(String(b.source || '')) ? 1 : 0;

                    return hostA - hostB;
                });

            callback({
                success: true,
                data: sortedStreams
            });
        } catch (error) {
            fail(callback, error);
        }
    }

    // =====================================
    // SKYSTREAM EXPORTS
    // =====================================

    globalThis.getHome = getHome;
    globalThis.search = search;
    globalThis.load = load;
    globalThis.loadStreams = loadStreams;
})();

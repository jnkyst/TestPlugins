/*
* SkyStream MoviesDrive provider
* Use only media you are authorized to access.
*
* Home screen (this revision)
* ---------------------------
* The home page now returns exactly four rows, in this order:
*
*   1. Latest Release     ->  /                        (site's "Latest Releases" grid)
*   2. Netflix            ->  /category/netflix/
*   3. Amazon Prime       ->  /category/amzn-prime-video/
*   4. JioHotstar         ->  /category/hotstar/
*
* Each row also carries fallback paths (the site renames categories
* from time to time, e.g. amazon-prime -> amzn-prime-video), so a
* renamed or temporarily missing category never blanks a row.
*
* Parser fixes
* ------------
* - Listings are read from the current card markup:
*     <a href="post"><div class="poster-card">
*        <div class="poster-image"><img src alt><span class="poster-quality"></div>
*        <div class="poster-info"><p class="poster-title"></p></div>
*     </div></a>
*   inside <div class="movies-grid" id="moviesGridMain">. The older
*   <article class="post"> cards are still supported, and the legacy
*   #moviesGridMain slice is kept as a last resort.
* - Row titles are shortened for display: "Download ... 480p | 720p |
*   1080p WEB-DL" becomes "The Body (Season 1) 2026 NETFLIX Series".
*   The full original title is still returned by load().
* - Search uses the site's own result page /search/<term>/ (the old
*   /lookup.php and /ts-search.php endpoints are both dead), with the
*   WordPress REST index as a fallback.
* - Series episodes and streams follow the site's current chain:
*   post page -> mdrive.lol/archive/NNNNN -> hubcloud.pw /
*   gdflix.vip -> direct R2 links. Legacy posts that still use
*   m4ulinks.* and nexdrive/vcloud/fastdl/vegadrive are kept working.
* - Post pages no longer publish og:image, so the poster is taken
*   from the first TMDB / Amazon / YouTube image in the article.
*
* Dynamic domain
* --------------
* The site moves to a new subdomain every few weeks (new3 -> new4 ->
* ... -> new8 -> ...). Instead of editing plugin.json each time, the
* provider reads the community-maintained domain list from
* https://github.com/phisher98/Utils/blob/main/domains.json and uses
* its "moviesdrive" entry as the site origin:
*
*   { "moviesdrive": "https://new8.moviesdrive.cyou", ... }
*
* manifest.baseUrl stays as the offline fallback: if GitHub / jsDelivr
* cannot be reached, or the listed domain does not answer, the bundled
* URL is used instead. Changing baseUrl in plugin.json is therefore
* only needed for devices that cannot reach the domain list at all.
*/

(function () {
'use strict';

// ── Dynamic domain resolution ──────────────────────────────────
// Every request goes through base(), so once the origin is resolved
// the whole provider (home, search, load, streams) follows it.
var DOMAIN_LIST = {
key: 'moviesdrive',
// raw.githubusercontent first, jsDelivr mirror second.
urls: [
'https://raw.githubusercontent.com/phisher98/Utils/main/domains.json',
'https://cdn.jsdelivr.net/gh/phisher98/Utils@main/domains.json'
]
};

// A full desktop UA is required by some download hosts (GDFliX
// answers 429 to a bare "Mozilla/5.0").
var DESKTOP_UA =
'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
'(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Diagnostics are silent by default. SkyStream's test runner prints
// every console call as a "[JS LOG]" / "[JS ERROR]" line, so a healthy
// run looked like it was complaining ("MoviesDrive origin: ...").
// Real failures still reach the user through the callback
// (success:false + message), so nothing is swallowed.
// Set DEBUG to true while developing to see resolver / host notes.
var DEBUG = false;

function note(message) {
if (!DEBUG) return;
if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
console.log('[MoviesDrive] ' + String(message));
}
}

var activeBase = '';    // resolved origin, '' until known
var baseRequest = null; // de-duplicates concurrent lookups

function manifestBase() {
return String(manifest.baseUrl || '').replace(/\/+$/, '');
}

function base() {
return activeBase || manifestBase();
}

// Accepts "https://new8.moviesdrive.cyou", "new8.moviesdrive.cyou"
// or "//host/" and returns a bare https origin - but only for a real
// MoviesDrive mirror. A typo, a stale entry or an unrelated host in
// the third-party list must never redirect the provider elsewhere.
function normalizeOrigin(value) {
var url = decode(String(value || '')).trim();

if (!url) return '';
if (url.indexOf('//') === 0) url = 'https:' + url;
if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

var match = url.match(/^(https?:\/\/[^\/?#]+)/i);

if (!match) return '';

var origin = match[1].replace(/\/+$/, '');

return isSiteUrl(origin) ? origin : '';
}

// The list is a flat object such as { "moviesdrive": "https://new8..." }.
// Fall back to a case/dash-insensitive key scan in case it gets renamed.
function pickDomain(list) {
if (!list || typeof list !== 'object') return '';

if (typeof list[DOMAIN_LIST.key] === 'string') {
return list[DOMAIN_LIST.key];
}

var keys = Object.keys(list);

for (var i = 0; i < keys.length; i++) {
var name = keys[i].toLowerCase().replace(/[^a-z0-9]/g, '');

if (name === 'moviesdrive' || name === 'moviesdrives' || name === 'moviesdrivemirror') {
if (typeof list[keys[i]] === 'string') return list[keys[i]];
}
}

return '';
}

async function domainFromList() {
for (var i = 0; i < DOMAIN_LIST.urls.length; i++) {
try {
var response = await http_get(DOMAIN_LIST.urls[i], {
'Accept': 'application/json',
'User-Agent': DESKTOP_UA
});

if (!response || (response.status && (response.status < 200 || response.status >= 400))) {
throw new Error('HTTP ' + (response && response.status));
}

var origin = normalizeOrigin(pickDomain(JSON.parse(String(response.body || ''))));

if (origin) return origin;
} catch (error) {
note(
'Domain list unavailable (' + DOMAIN_LIST.urls[i] + '): ' + String(error)
);
}
}

return '';
}

async function reachable(origin) {
try {
await get(origin + '/');
return true;
} catch (error) {
return false;
}
}

// Resolves once per session: listed domain first, manifest as backup.
// A stale entry (or a mirror blocked for this user) is skipped, so the
// app never ends up pinned to a dead origin.
async function ensureBase() {
if (activeBase) return activeBase;
if (baseRequest) return baseRequest;

baseRequest = (async function () {
var candidates = [];

try {
var listed = await domainFromList();
if (listed) candidates.push(listed);
} catch (error) {
note('Domain lookup failed: ' + String(error));
}

if (manifestBase() && candidates.indexOf(manifestBase()) < 0) {
candidates.push(manifestBase());
}

for (var i = 0; i < candidates.length; i++) {
if (await reachable(candidates[i])) {
activeBase = candidates[i];
note('MoviesDrive origin: ' + activeBase);
return activeBase;
}

note('MoviesDrive origin unreachable: ' + candidates[i]);
}

activeBase = manifestBase();
return activeBase;
})();

try {
return await baseRequest;
} catch (error) {
activeBase = manifestBase();
return activeBase;
}
}

// Named HTML entities the site actually uses in titles and synopses.
// Without this, WP text such as "officer&rsquo;s" reached the app raw.
var NAMED_ENTITIES = {
amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ',
rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201D', ldquo: '\u201C',
ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', bull: '\u2022',
middot: '\u00B7', times: '\u00D7', deg: '\u00B0',
laquo: '\u00AB', raquo: '\u00BB', sbquo: '\u201A', bdquo: '\u201E'
};

function decode(value) {
return String(value || '')
.replace(/&#x([0-9a-f]+);/gi, function (_, number) {
return String.fromCharCode(parseInt(number, 16));
})
.replace(/&#(\d+);/g, function (_, number) {
return String.fromCharCode(parseInt(number, 10));
})
.replace(/&([a-z][a-z0-9]{1,10});/gi, function (all, name) {
var named = NAMED_ENTITIES[name.toLowerCase()];
return named === undefined ? all : named;
});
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

// Base64 decode that works even if the host JS engine has no atob().
function safeAtob(value) {
var input = String(value || '').replace(/\s/g, '');

if (typeof atob === 'function') {
return atob(input);
}

var chars =
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
var output = '';
var i = 0;

while (i < input.length) {
var a = chars.indexOf(input.charAt(i++));
var b = chars.indexOf(input.charAt(i++));
var c = chars.indexOf(input.charAt(i++));
var d = chars.indexOf(input.charAt(i++));

if (a < 0 || b < 0) break;

var n = (a << 18) | (b << 12) | ((c & 63) << 6) | (d & 63);

output += String.fromCharCode((n >> 16) & 255);
if (c !== 64 && c >= 0) output += String.fromCharCode((n >> 8) & 255);
if (d !== 64 && d >= 0) output += String.fromCharCode(n & 255);
}

return output;
}

// ── Single-source domain handling ──────────────────────────────
// Only ONE place controls the site origin: manifest.baseUrl in
// plugin.json. isSiteUrl() recognises every known MoviesDrive
// mirror via a host pattern (any *.moviesdrive.* mirror), and
// normalizeSiteUrl() rewrites any of them to base().
// Changing baseUrl in plugin.json is therefore sufficient when the
// domain moves (e.g. new3 -> new4 -> moviesdrive.foo) - the code
// fetches from the new origin and old/bookmarked URLs keep resolving.
function isSiteUrl(url) {
var host = (String(url || '').match(/^https?:\/\/([^\/:?#]+)/i) || [])[1] || '';
host = host.toLowerCase().replace(/^www\./i, '');
if (!host) return false;
// Every MoviesDrive mirror, whatever TLD the project moves to next:
// moviesdrive.cyou, moviesdrive.garden, moviesdrives.mov, ... The
// download hosts (mdrive.lol, hubcloud.pw, gdflix.vip, pixeldrain)
// deliberately do NOT match, otherwise normalizeSiteUrl() would
// rewrite them back to baseUrl and break playback.
if (/(^|\.)moviesdrives?\.[a-z]{2,12}$/i.test(host)) return true;
return false;
}

function normalizeSiteUrl(url) {
if (!isSiteUrl(url)) return String(url || '');
return String(url).replace(/^https?:\/\/[^\/]+/i, base());
}

function absolute(url) {
url = decode(url || '').trim();

if (/^https?:\/\//i.test(url)) {
return normalizeSiteUrl(url);
}

if (url.indexOf('//') === 0) {
return normalizeSiteUrl('https:' + url);
}

if (url.charAt(0) === '/') {
return base() + url;
}

return url ? base() + '/' + url : '';
}

function directImageUrl(url) {
url = absolute(url);

// Older posts used an image-proxy URL whose `u` parameter holds the
// original image URL encoded with Base64. The current site serves
// TMDB images directly, so this only runs for legacy proxy URLs.
if (/^https:\/\/img\.[a-z0-9.-]+\//i.test(url)) {
var match = url.match(/[?&]u=([^&]+)/i);

if (match) {
try {
var encoded = decodeURIComponent(match[1])
.replace(/-/g, '+')
.replace(/_/g, '/');
var original = safeAtob(encoded);

if (/^https:\/\/image\.tmdb\.org\/t\/p\/[a-z0-9]+\/[A-Za-z0-9]+\.(?:jpe?g|png|webp)$/i.test(original)) {
return original;
}
} catch (error) {
note('Could not decode poster URL: ' + String(error));
}
}
}

return url;
}

// Current post pages publish no og:image meta tag. The poster is the
// first artwork image inside the article: TMDB, Amazon or a YouTube
// channel thumbnail. Screenshots (catimages.org) and the site logo
// are ignored by only accepting those known artwork hosts.
function contentPoster(html) {
var images = html.match(/<img\b[^>]*>/gi) || [];

for (var i = 0; i < images.length; i++) {
var src = absolute(
attr(images[i], 'data-src') ||
attr(images[i], 'data-lazy-src') ||
attr(images[i], 'src')
);

if (!src) continue;

if (/^https:\/\/(?:image\.tmdb\.org|m\.media-amazon\.com|yt3\.ggpht\.com|lh3\.googleusercontent\.com|i\.imgur\.com)\//i.test(src)) {
return src;
}
}

return '';
}

// Post pages expose no meta description, so the synopsis is read
// from the block right after the "Storyline" heading:
//   <h3>&diams; Storyline-</h3><h5>Set in the year 1258 ...</h5>
function synopsis(html) {
var heads = /<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi;
var match;

while ((match = heads.exec(html)) !== null) {
if (!/\b(storyline|synopsis|plot|story)\b/i.test(text(match[0]))) continue;

// The synopsis is the very next heading or paragraph after the label.
var next = /<(h[1-6]|p)\b[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(html.slice(heads.lastIndex));

if (!next) continue;

var body = text(next[2]);

// Ignore layout labels such as "Screenshots" or "Watch Free".
if (body.length < 40 || /^(?:screen\s*-?\s*shots?|download|watch(?:\s+online)?|trailer)\b/i.test(body)) {
continue;
}

return body;
}

return '';
}

function tmdbSize(url, size) {
return String(url || '').replace(
/^(https:\/\/image\.tmdb\.org\/t\/p\/)[a-z0-9]+(\/[A-Za-z0-9]+\.(?:jpe?g|png|webp))$/i,
'$1' + size + '$2'
);
}

function isSourcePage(url) {
// Accept any known MoviesDrive mirror, not just the current baseUrl, so
// that search results / bookmarks from any mirror still resolve
// after the domain moves.
if (!url) return false;
if (isSiteUrl(url)) return true;
return url.indexOf(base() + '/') === 0;
}

// Post pages live at the site root (/some-movie-slug/). Category,
// pagination and WordPress system paths are not playable posts.
function isPostPage(url) {
if (!isSourcePage(url)) return false;

// Normalise first so that any mirror URL is judged against
// the same path rules as the current site URL.
var normalized = normalizeSiteUrl(url);
var path = normalized.slice(base().length + 1);

return !/^(category|page|wp-|search|author|tag|date|feed|comments|privacy|terms|contact|about|dmca|how-to-download)(\/|$)/i.test(path);
}

async function get(url) {
var response = await http_get(url, {
'User-Agent': DESKTOP_UA,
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

function cleanTitle(value) {
return text(value)
.replace(/^download\s+/i, '')
.trim();
}

// Home rows show dozens of titles side by side, so trim the SEO tail
// ("... 480p | 720p | 1080p | 2160p 4K WEB-DL") that the site appends
// to every post title. load() keeps using the full title.
function displayTitle(value) {
var full = cleanTitle(value);

var shortened = full
.replace(/\s*[\[\(\{]\s*(?:480p|720p|1080p|1440p|2160p|4k|2k)\b[\s\S]*$/i, '')
.replace(/\s+(?:480p|720p|1080p|1440p|2160p|4k|2k)\b[\s\S]*$/i, '')
.replace(/\s*\|\s*[\s\S]*$/, '')
.replace(/[\s\-–—|,:\/.]+$/, '')
.trim();

return shortened.length >= 4 ? shortened : full;
}

function kind(title, url) {
// Short carousel titles often contain only the name and year. The
// post URL still contains "season" or "series", so inspect both.
var value = String(title || '') + ' ' + String(url || '');

return /\b(series|season|episodes?|s\d{1,2}e\d{1,3}|tv[ -]?shows?|reality[ -]?shows?|game[ -]?shows?|talk[ -]?shows?|k[ -]?dramas?|c[ -]?dramas?)\b/i.test(value)
? 'series'
: 'movie';
}

function yearOf(title) {
var match = String(title || '').match(/\b(19\d{2}|20\d{2})\b/);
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

// Current markup (2026 layout):
//   <div class="movies-grid" id="moviesGridMain">
//     <a href="/post-slug/"><div class="poster-card">
//        <div class="poster-inner">
//          <div class="poster-image"><img src=".." alt=".."><span class="poster-quality">4K</span></div>
//          <div class="poster-info"><p class="poster-title">..</p></div>
//        </div>
//     </div></a>
//     ...
//   </div>
// Older cached pages used <article class="post"> cards (or a bare
// #moviesGridMain wrapper). All three shapes are handled here, and
// scoping to the grid means navigation, ads and "You May Also Like"
// sidebars are never picked up.
function listingScope(html) {
var articles =
html.match(/<article\b[^>]*class=["'][^"']*\bpost\b[^"']*["'][^>]*>[\s\S]*?<\/article\s*>/gi);

if (articles && articles.length) {
return articles.join('\n');
}

var gridPattern =
/<(?:div|section|main)\b(?=[^>]*(?:\bid=["']moviesGridMain["']|\bclass=["'][^"']*\b(?:movies-grid|poster-grid|movie-grid)\b[^"']*["']))[^>]*>/i;

var grid = gridPattern.exec(html);

if (grid) {
var start = grid.index + grid[0].length;
var remainder = html.slice(start);
var end = /<\/section\s*>|<nav\b[^>]*class=["'][^"']*(?:pagination|nav-links|page-numbers)/i.exec(remainder);

return remainder.slice(0, end ? end.index : remainder.length);
}

// Last resort: scan the whole page. Only anchors that actually carry
// a poster image are kept below, which keeps menus and ads out.
return String(html || '');
}

function listings(html) {
var items = [];
var seen = {};
var scope = listingScope(html);

if (!scope) {
throw new Error('Post list not found; the site layout may have changed');
}

var anchors =
scope.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];

anchors.forEach(function (anchor) {
var opening =
(anchor.match(/^<a\b[^>]*>/i) || [])[0] || '';

var href = absolute(attr(opening, 'href'));

if (!isPostPage(href) || seen[href]) {
return;
}

var image =
(anchor.match(/<img\b[^>]*>/i) || [])[0] || '';

if (!image) return;

var titleTag =
(anchor.match(/<p\b[^>]*class=["'][^"']*poster-title[^"']*["'][^>]*>[\s\S]*?<\/p\s*>/i) || [])[0] || '';

var rawTitle =
attr(image, 'alt') || text(titleTag) || text(anchor);

var title = displayTitle(rawTitle);

if (!title) return;

var poster = absolute(
attr(image, 'data-src') ||
attr(image, 'data-lazy-src') ||
attr(image, 'data-original') ||
attr(image, 'src')
);

if (!poster) return;

seen[href] = true;

var badge =
text((anchor.match(/<span\b[^>]*class=["'][^"']*poster-quality[^"']*["'][^>]*>[\s\S]*?<\/span\s*>/i) || [])[0]);

var item = new MultimediaItem({
title: title,
url: href,
posterUrl: poster,
type: kind(rawTitle, href),
year: yearOf(rawTitle) || yearOf(title)
});

// Optional: shown by some SkyStream builds, ignored by the rest.
if (badge) item.quality = badge;

items.push(item);
});

return items;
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

var FALLBACK_POSTER = '/wp-content/uploads/2022/10/not-available.jpg';

// The site's search lives at the pretty URL /search/<term>/ and
// renders the same poster grid as the home page.
function searchPath(term, pageNumber) {
var path = '/search/' + encodeURIComponent(term) + '/';

return pageNumber > 1 ? path + 'page/' + pageNumber + '/' : path;
}

// JSON fallback: the WordPress REST search index. It only carries
// titles and permalinks (no artwork), so a placeholder poster is used.
async function restSearch(term, pageNumber) {
var url =
base() +
'/wp-json/wp/v2/search?search=' +
encodeURIComponent(term) +
'&per_page=30&page=' +
pageNumber;

var hits = JSON.parse(await get(url));

if (!Array.isArray(hits)) {
throw new Error('Unexpected search response');
}

var seen = {};

return hits
.map(function (hit) {
var href = absolute(hit && hit.url ? hit.url : '');
var rawTitle = cleanTitle(
decode(String((hit && hit.title) || '').replace(/<[^>]*>/g, ''))
);
var title = displayTitle(rawTitle);

if (hit && hit.subtype && hit.subtype !== 'post') return null;
if (!isPostPage(href) || !title || seen[href]) return null;

seen[href] = true;

return new MultimediaItem({
title: title,
url: href,
posterUrl: absolute(FALLBACK_POSTER),
type: kind(rawTitle, href),
year: yearOf(rawTitle) || yearOf(title)
});
})
.filter(function (item) {
return item !== null;
});
}

async function searchItems(term, pageNumber) {
// 1. The site's own search page - full results with posters.
try {
var items = listings(await get(base() + searchPath(term, pageNumber)));

if (items.length) return items;
} catch (error) {
note('Search page failed: ' + String(error));
}

// 2. WordPress REST search index.
try {
return await restSearch(term, pageNumber);
} catch (error) {
note('REST search failed: ' + String(error));
}

return [];
}

// =====================================
// HOME
// =====================================

// The four SkyStream home rows. `paths` is a priority list: the first
// path that returns cards wins, so renaming a category on the site
// only needs one more entry here instead of a rewrite.
//
// Verified against new3.moviesdrive.cyou (Nov 2026):
//   /                        -> "Latest Releases" grid (25 cards)
//   /category/netflix/       -> Netflix
//   /category/amzn-prime-video/ -> "AMZN PRIME VIDEO"
//   /category/hotstar/       -> "Hotstar" (JioHotstar titles)
var HOME_SECTIONS = [
{
name: 'Latest Release',
paths: ['/', '/page/1/']
},
{
name: 'Netflix',
paths: ['/category/netflix/']
},
{
name: 'Amazon Prime',
paths: ['/category/amzn-prime-video/', '/category/amazon-prime-video/', '/category/amazon-prime/']
},
{
name: 'JioHotstar',
paths: ['/category/hotstar/', '/category/jiohotstar/', '/category/jio-hotstar/', '/category/disney-plus-hotstar/']
}
];

async function sectionItems(section) {
var lastError = null;

for (var i = 0; i < section.paths.length; i++) {
var path = section.paths[i];

try {
var items = listings(await get(base() + path));

if (items.length) {
return { items: items, path: path, error: null };
}
} catch (error) {
lastError = error;
note(
'Home section ' +
section.name +
' (' +
path +
'): ' +
String(error)
);
}
}

return { items: [], path: '', error: lastError };
}

async function getHome(callback) {
try {
// Resolve the current domain before building any row URL.
await ensureBase();

var results = await Promise.all(
HOME_SECTIONS.map(function (section) {
return sectionItems(section);
})
);

var data = {};
var total = 0;

HOME_SECTIONS.forEach(function (section, index) {
// Empty rows are omitted: SkyStream renders blank rows for them.
if (!results[index].items.length) return;
data[section.name] = results[index].items;
total += results[index].items.length;
});

if (!total) {
var firstError = results.find(function (result) {
return result.error;
});

throw firstError && firstError.error
? firstError.error
: new Error('No home items found');
}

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
await ensureBase();

var term = String(query || '').trim();

if (!term) {
return callback({
success: true,
data: []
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

// Headings on post pages and link-list pages, e.g.
// "Season 1 Single Episodes 720p [600MB/E]" or "-:Episodes: 3:-".
function headings(html) {
var list = [];
var re = /<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi;
var m;

while ((m = re.exec(html)) !== null) {
list.push({
start: m.index,
end: re.lastIndex,
label: text(m[0])
});
}

return list;
}

// Numeric resolution of a label: "720p" -> 720, "4k" -> 2160,
// anything without a resolution -> 0.
function resolutionOf(value) {
var match = String(value || '').match(/\b(480p|576p|720p|1080p|1440p|2160p|2k|4k)\b/i);

if (!match) return 0;

var token = match[1].toLowerCase();

if (token === '4k') return 2160;
if (token === '2k') return 1440;

return Number(token.replace(/[^0-9]/g, '')) || 0;
}

// Episode numbers from a heading such as "EP01 - 480p [280 MB]",
// "Episode 3" or "Episodes: 13-17".
// The range end is rejected when it is really a resolution of the
// file: without this, "EP01 - 480p" became "Episodes 1-480 (combined
// file)" and one episode turned into 480.
var RESOLUTIONS = [144, 240, 360, 480, 540, 576, 720, 900, 1080, 1440, 2160, 4320];

function episodeNumbers(label) {
var match = String(label || '').match(
/\b(?:episodes?|ep)\s*[.:]?\s*(\d{1,3})(?!\d)(?!\s*p\b)(?:\s*(?:[-–—+]|\bto\b)\s*(?:ep(?:isode)?s?\s*)?(\d{1,3})(?!\d))?/i
);

if (!match) return null;

var first = Number(match[1]);
var last = match[2] ? Number(match[2]) : first;

if (last !== first && (last < first || RESOLUTIONS.indexOf(last) >= 0)) {
last = first;
}

if (!first) return null;

return { first: first, last: last };
}

function anchorsIn(html) {
return html.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];
}

function anchorHref(anchor, page) {
var tag = (anchor.match(/^<a\b[^>]*>/i) || [])[0] || '';
return pageUrl(attr(tag, 'href'), page);
}

async function seriesEpisodes(html, seriesUrl) {
var titleTag = (html.match(/<h1\b[^>]*>[\s\S]*?<\/h1\s*>/i) || [])[0] || '';
var fallbackSeasonMatch = text(titleTag).match(/\bseason\s*(\d+)\b|\bs0*(\d+)/i);
var fallbackSeason = fallbackSeasonMatch ? Number(fallbackSeasonMatch[1] || fallbackSeasonMatch[2]) : 1;

// 1. Find the download groups on the post page. Current posts link
// each quality to mdrive.lol/archive/<id>; older ones used one
// m4ulinks.* (or nexdrive.beer) page per quality. Quality and season
// are read from the link text and from the nearest heading above it.
var heads = headings(html);
var groups = [];

function nearest(pos, pattern) {
for (var i = heads.length - 1; i >= 0; i--) {
if (heads[i].start >= pos) continue;
var match = heads[i].label.match(pattern);
if (match) return match;
}
return null;
}

(function collectGroups() {
var re = /<a\b[^>]*>[\s\S]*?<\/a\s*>/gi;
var m;

while ((m = re.exec(html)) !== null) {
var label = text(m[0]);

// "Zip [1.79 GB]" buttons are whole-season archives, not episodes.
if (!label || /^zip\b/i.test(label)) continue;

var link = anchorHref(m[0], seriesUrl);
if (!link) continue;

var isArchiveHost = isMdriveUrl(link);
var isNewHost = /^https:\/\/m4ulinks\.[a-z]+\/number\/\d+/i.test(link);
var isLegacyHost = /^https:\/\/(?:www\.)?nexdrive\.beer\//i.test(link);

if (!isArchiveHost && !isNewHost && !isLegacyHost) continue;

// The link's own text is authoritative. Previously 480p links were
// not recognised here ("480p Single Episode"), so they inherited the
// 720p label of the group above them and showed up in the app as
// "720P" while actually playing a 480p file.
var quality =
(label.match(/\b(480p|576p|720p|1080p|1440p|2160p|2k|4k)\b/i) || [])[1] ||
(nearest(m.index, /\b(720p|1080p|1440p|2160p|2k|4k)\b/i) || [])[1];

if (!quality) continue;

// 480p and below stay out: the stream list drops them anyway, so
// fetching those archive pages would only waste requests.
if (resolutionOf(quality) && resolutionOf(quality) < 720) continue;

var seasonMatch = nearest(m.index, /\bseason\s*(\d{1,2})\b|\bs(\d{1,2})\b/i);
var season = seasonMatch ? Number(seasonMatch[1] || seasonMatch[2]) : fallbackSeason;

if (!groups.some(function (g) { return g.url === link; })) {
groups.push({
url: link,
season: season || fallbackSeason,
quality: String(quality).toUpperCase(),
legacy: isLegacyHost
});
}
}
})();

var entries = {};

// 2. Open each link page and collect the file-host links per
// episode. New pages list "-:Episodes: N:-" headings followed
// by HubCloud / GDFlix buttons.
var pages = [];
for (var start = 0; start < Math.min(groups.length, 12); start += 3) {
var batch = await Promise.all(groups.slice(start, start + 3).map(async function (group) {
try { return { group: group, html: await get(group.url) }; }
catch (e) { note('Episode list request failed: ' + String(e)); return null; }
}));
pages = pages.concat(batch);
}

function add(group, first, last, links, size) {
if (!first || !links.length) return;
last = last || first;
var key = group.season + ':' + first + ':' + last;
if (!entries[key]) entries[key] = { season: group.season, first: first, last: last, links: [] };
links.forEach(function (url) {
if (!entries[key].links.some(function (e) { return e.url === url; })) {
// The size is carried in the episode payload so the app can show
// "1080P, 2.69 GB" before any host is contacted.
entries[key].links.push({ url: url, quality: group.quality, size: size || '' });
}
});
}

pages.forEach(function (page) {
if (!page) return;

if (page.group.legacy) {
// Legacy NexDrive pages list individual episode headings with
// V-Cloud / FastDL / V-Drive links underneath.
var episodeHeads = [], er = /<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi, match;
while ((match = er.exec(page.html)) !== null) {
var headLabel = text(match[0]);
var ep = episodeNumbers(headLabel);
if (ep) episodeHeads.push({ start: match.index, end: er.lastIndex, first: ep.first, last: ep.last, size: sizeIn(headLabel) });
}
if (!episodeHeads.length) {
add(page.group, 1, 1, [page.group.url]);
return;
}
episodeHeads.forEach(function (ep, i) {
var end = i + 1 < episodeHeads.length ? episodeHeads[i + 1].start : page.html.length;
var links = extractLinks(page.html.slice(ep.end, end), page.group.url).filter(function (url) {
return isVcloud(url) || isFastDl(url) || isVDrive(url);
});
add(page.group, ep.first, ep.last, links, ep.size);
});
return;
}

var pageHeads = headings(page.html);
var epBlocks = [];

// Current link pages (mdrive.lol/archive/NNN) mark every episode with
// a heading such as "EP01 – 480p [280.81 MB]"; older hubcloud list
// pages used "-:Episodes: 3:-". Both forms are recognised, including
// combined ranges like "Episodes: 13-17".
pageHeads.forEach(function (h) {
var ep = episodeNumbers(h.label);

if (!ep) return;

epBlocks.push({
start: h.end,
first: ep.first,
last: ep.last,
size: sizeIn(h.label)
});
});

function hostLinksIn(region) {
return anchorsIn(region)
.map(function (a) { return anchorHref(a, page.group.url); })
.filter(function (url) {
return isHubCloud(url) || isGdflix(url);
});
}

if (epBlocks.length) {
// Each episode block runs until the next episode heading, so the
// HubCloud / GDFliX buttons that sit in their own <h5> tags are
// still captured.
epBlocks.forEach(function (block, i) {
var end = i + 1 < epBlocks.length ? epBlocks[i + 1].start : page.html.length;
add(page.group, block.first, block.last, hostLinksIn(page.html.slice(block.start, end)), block.size);
});
} else {
// A link page without episode headings holds a single file for
// the whole season; keep it as one item, not fake episodes.
add(page.group, 1, 1, hostLinksIn(page.html));
}
});

return Object.keys(entries).map(function (key) {
var ep = entries[key];
var name = ep.first === ep.last ? 'Episode ' + ep.first : 'Episodes ' + ep.first + '–' + ep.last + ' (combined file)';
var fallbackUrl = seriesUrl.split('#')[0] + '#skyepisode=' + encodeURIComponent(JSON.stringify(ep.links));
var fastDirect = ep.links.find(function (entry) {
return entry && isFastDl(entry.url);
});

// Keep episode URLs short and directly resolvable. Use the encoded
// multi-host form only when an episode has no FastDL link.
return new Episode({
name: name,
url: fastDirect
? fastDirect.url + '&quality=' + encodeURIComponent(fastDirect.quality || 'Auto')
: fallbackUrl,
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
// The origin has to be known before a mirror URL can be rewritten.
await ensureBase();

url = normalizeSiteUrl(url);

if (!isSourcePage(url)) {
throw new Error('Not a page on the configured site');
}

var html = await get(url);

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

var originalPoster = directImageUrl(
attr(imageTag, 'content') ||
meta(html, 'og:image') ||
contentPoster(html)
);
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
meta(html, 'description') ||
meta(html, 'og:description') ||
synopsis(html),
episodes: episodes
});

callback({
success: true,
data: item
});
} catch (error) {
fail(callback, error);
}
}

// =====================================
// STREAM HELPERS
// =====================================

// ── File sizes ────────────────────────────────────────────────
// Three sources are used, most accurate first:
//   1. HubCloud share pages print "File Size 710.02 MB"
//   2. PixelDrain's metadata API returns exact bytes
//   3. post / link pages label buttons like "720p x264 [1.82 GB]"
function humanSize(bytes) {
var value = Number(bytes);

if (!value || !isFinite(value) || value <= 0) return '';

var units = ['B', 'KB', 'MB', 'GB', 'TB'];
var index = 0;

while (value >= 1024 && index < units.length - 1) {
value = value / 1024;
index++;
}

var rounded = value >= 100 ? String(Math.round(value)) : value.toFixed(2).replace(/\.?0+$/, '');

return rounded + ' ' + units[index];
}

// "720p x264 [1.82 GB]" / "File Size 710.02 MB" -> "1.82 GB" / "710.02 MB"
function sizeIn(value) {
var match = String(value || '').match(/\b(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB)\b/i);

return match ? match[1] + ' ' + match[2].toUpperCase() : '';
}

function hubCloudSize(html) {
var match = String(html || '').match(/File\s*Size[^0-9]{0,40}(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB)/i);

return match ? match[1] + ' ' + match[2].toUpperCase() : '';
}

function mediaUrl(url) {
if (/^https?:\/\/(?:www\.)?megaup\.net\//i.test(url)) {
return false;
}

return (
/^https?:\/\/[^\s]+\.(?:mp4|m3u8|mkv)(?:[?#].*)?$/i.test(url) ||
/^https:\/\/pub-[a-f0-9]{32}\.r2\.dev\//i.test(url) ||
/^https:\/\/[A-Za-z0-9-]+\.r2\.cloudflarestorage\.com\//i.test(url) ||
/^https:\/\/(?:[A-Za-z0-9-]+\.)+(?:googleusercontent|googlevideo)\.com\//i.test(url)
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

// Anchors paired with the quality of the nearest preceding heading,
// so "480p" buttons on a link page are labelled 480p, etc.
function linksWithQuality(html, page, fallbackQuality) {
var events = [];
var m;

var hre = /<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi;
while ((m = hre.exec(html)) !== null) {
var heading = text(m[0]);
var q = heading.match(/\b(2160p|1080p|1440p|720p|480p|4k|2k)\b/i);
var headingSize = sizeIn(heading);

if (q || headingSize) {
events.push({
index: m.index,
quality: q ? q[1].toUpperCase() : '',
size: headingSize
});
}
}

var are = /<a\b[^>]*>[\s\S]*?<\/a\s*>/gi;
while ((m = are.exec(html)) !== null) {
var link = anchorHref(m[0], page);
if (!link) continue;

var label = text(m[0]);

// Whole-season ZIP buttons are not playable and only pollute the list.
if (/^zip\b/i.test(label)) continue;

// A link whose own text names a quality ("720p x264 [1.82 GB]") is
// more precise than the heading above it, so prefer it.
var own = label.match(/\b(2160p|1080p|1440p|720p|480p|4k|2k)\b/i);

events.push({
index: m.index,
url: link,
quality: own ? own[1].toUpperCase() : '',
size: sizeIn(label),
label: label
});
}

events.sort(function (a, b) { return a.index - b.index; });

var current = fallbackQuality || 'Auto';
var currentSize = '';
var out = [];

events.forEach(function (e) {
if (e.quality) {
current = e.quality;
}

if (e.size) {
currentSize = e.size;
}

if (e.url) {
out.push({
url: e.url,
quality: e.quality || current,
size: e.size || currentSize,
label: e.label
});
}
});

return out;
}

function isFastDl(url) {
return /^https:\/\/(?:[A-Za-z0-9-]+\.)?fastdl\.[a-z]{2,10}\/(?:embed\?download=[A-Za-z0-9_-]+|dl\.php\?link=https(?:%3A|:))/i.test(url || '');
}

function fastDlRedirect(html) {
var match = String(html || '').match(
/\bvar\s+reurl\s*=\s*["'](https:\/\/fastdl\.beer\/dl\.php\?link=[^"']+)["']/i
);

return match ? decode(match[1]).trim() : '';
}

function nextHost(url) {
if (isMdriveUrl(url)) return true;
if (isVcloud(url)) return true;
if (isFastDl(url)) return true;
if (/^https:\/\/m4ulinks\.[a-z]+\/number\/\d+/i.test(url)) return true;
if (/^https:\/\/m4uplay\.quest\/file\//i.test(url)) return true;
if (isHubCloud(url)) return true;
if (isGdflix(url)) return true;
if (/^https:\/\/pixeldrain\.dev\/u\/[A-Za-z0-9]+\/?(?:\?.*)?$/i.test(url)) return true;
// Ignore NexDrive navigation/category pages, which contain unrelated files.
return /^https:\/\/(?:www\.)?nexdrive\.beer\/genxfm\d+\/?(?:[?#].*)?$/i.test(url);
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

if (!match) return '';

try {
var decodedUrl = safeAtob(safeAtob(match[1]));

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

function qualityRank(stream) {
var label = String(stream.source || '').toUpperCase();

if (label.indexOf('2160P') >= 0 || label.indexOf('4K') >= 0) return 2160;
if (label.indexOf('1440P') >= 0 || label.indexOf('2K') >= 0) return 1440;
if (label.indexOf('1080P') >= 0) return 1080;
if (label.indexOf('720P') >= 0) return 720;
if (label.indexOf('480P') >= 0) return 480;

return 0;
}

// Vega Drive share pages require a session and prepare a short-lived URL.
function isVDrive(url) {
return /^https:\/\/one\.vegadrive\.(?:me|app)\/s\/[A-Za-z0-9_-]+\/?(?:\?.*)?$/i.test(url || '');
}

async function resolveVDrive(shareUrl) {
var match = String(shareUrl).match(/^https:\/\/one\.vegadrive\.(?:me|app)\/s\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/i);
if (!match) throw new Error('Unsupported V-Drive share URL');
var id = match[1];
var root = 'https://one.vegadrive.me';
var jar = {};

async function request(url, referer, accept) {
var headers = { 'User-Agent': DESKTOP_UA, 'Accept': accept || 'text/html,application/xhtml+xml' };
if (referer) headers.Referer = referer;
var cookies = Object.keys(jar).map(function (key) { return key + '=' + jar[key]; }).join('; ');
if (cookies) headers.Cookie = cookies;
var response = await http_get(url, headers);
if (!response || (response.status && (response.status < 200 || response.status >= 400))) {
throw new Error('V-Drive HTTP ' + (response && response.status));
}
var all = response.headers || {};
var cookieValue = all['set-cookie'] || all['Set-Cookie'] || all['set-cookie'];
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
await request(share);
await request(intermediate, share);
var prepare = root + '/__vega_bridge/prepare/' + id + '?provider=skydrop';
var fetchLink = root + '/download-link/' + id + '/skydrop';
var data;
for (var attempt = 0; attempt < 3; attempt++) {
data = JSON.parse(await request(prepare, intermediate, 'application/json'));
if (data.ready === true) {
if (typeof data.download_url !== 'string') {
data = JSON.parse(await request(fetchLink, intermediate, 'application/json'));
}
if (data.ready === true && typeof data.download_url === 'string') {
// Only accept Google-hosted HTTPS URLs, as Vega Drive's page does.
if (!/^https:\/\/(?:[A-Za-z0-9-]+\.)+(?:googleusercontent|googlevideo)\.com(?::443)?\//i.test(data.download_url)) {
throw new Error('Unexpected V-Drive download host');
}
return data.download_url;
}
}
if (attempt < 2) await new Promise(function (resolve) { setTimeout(resolve, 2000); });
}
throw new Error('V-Drive link not ready');
}

// HubCloud share pages hide the real file behind a "generate link"
// endpoint (gamerxyt.com). That page lists presigned R2 download
// URLs for the file, which the player can stream directly.
// Download hosts rotate their TLD as often as the site does
// (hubcloud.pw -> hubcloud.mov, gdflix.vip -> new12.gdflix.io,
// mdrive.lol), so match the brand name instead of one fixed domain.
function isMdriveUrl(url) {
return /^https:\/\/mdrive\.[a-z]{2,10}\/archive\/\d+\/?(?:[?#].*)?$/i.test(url || '');
}

function isHubCloud(url) {
return /^https:\/\/(?:[A-Za-z0-9-]+\.)?hubcloud\.[a-z]{2,10}\/drive\/[A-Za-z0-9_-]+\/?(?:\?.*)?$/i.test(url || '');
}

function isVcloud(url) {
return /^https:\/\/(?:[A-Za-z0-9-]+\.)?vcloud\.[a-z]{2,10}\//i.test(url || '');
}

// Combined episode packs (e.g. "Episodes: 13-17") are uploaded as
// ZIP archives. No video player can stream a ZIP, so detect them
// from the original filename shown in the page <title> and report
// them clearly instead of returning unplayable streams.
function isArchiveFile(html) {
var titleTag =
(html.match(/<title\b[^>]*>[\s\S]*?<\/title>/i) || [])[0] || '';

return /\.(zip|rar|7z)$/i.test(text(titleTag));
}

// PixelDrain (PixelServer) file pages. HubCloud mirrors some files
// there; validate each mirror via the metadata API before offering
// it as a stream. Priority: HubCloud first, PixelServer second.
function isPixelDrain(url) {
return /^https:\/\/pixeldrain\.dev\/u\/[A-Za-z0-9]+\/?(?:\?.*)?$/i.test(url || '');
}

async function resolvePixelDrain(shareUrl) {
var match = String(shareUrl).match(/^https:\/\/pixeldrain\.dev\/u\/([A-Za-z0-9]+)/i);
if (!match) throw new Error('Unsupported PixelDrain URL');
var id = match[1];

var response = await http_get(
'https://pixeldrain.dev/api/file/' + id + '/info',
{ 'Accept': 'application/json', 'User-Agent': DESKTOP_UA }
);

if (!response || response.status < 200 || response.status >= 300) {
throw new Error('PixelDrain metadata HTTP ' + (response && response.status));
}

var info = JSON.parse(String(response.body || ''));
var mime = String((info && info.mime_type) || '');

if (/zip|rar|7z/i.test(mime)) {
throw new Error('Archive pack (ZIP) cannot be streamed');
}

if (!info || info.success !== true || info.can_download === false || !/^video\//i.test(mime)) {
throw new Error('PixelDrain file is not a playable video');
}

return {
url: 'https://pixeldrain.dev/api/file/' + id,
size: humanSize(info && info.size) || sizeIn(String((info && info.name) || ''))
};
}

async function resolveHubCloud(shareUrl) {
var html = await get(shareUrl);

if (isArchiveFile(html)) {
throw new Error('Archive pack (ZIP) cannot be streamed');
}

var urls = [];
var pixelIds = [];
// HubCloud prints the real file size on both its page and the
// gamerxyt mirror page, so whichever answers first wins.
var pageSize = hubCloudSize(html);

function collect(source) {
var re = /https:\/\/[A-Za-z0-9-]+\.r2\.cloudflarestorage\.com\/[^\s"'<>]+/gi;
var m;
while ((m = re.exec(source)) !== null) {
var u = decode(m[0]);
if (!urls.some(function (entry) { return entry.url === u; })) {
urls.push({ url: u, size: pageSize });
}
}
var pixelRe = /https:\/\/pixeldrain\.dev\/u\/([A-Za-z0-9]+)/gi;
while ((m = pixelRe.exec(source)) !== null) {
if (pixelIds.indexOf(m[1]) < 0) pixelIds.push(m[1]);
}
}

collect(html);

var match = html.match(/https:\/\/gamerxyt\.com\/hubcloud\.php\?[^\s"'<>]+/i);
if (match) {
var mirrorHtml = await get(decode(match[0]));
pageSize = pageSize || hubCloudSize(mirrorHtml);
collect(mirrorHtml);
}

if (!urls.length) {
// Last resort: the hbplay player link carries the direct URL
// Base64-encoded in its `u` parameter.
var hb = html.match(/hbplay\.pages\.dev\/\?u=([A-Za-z0-9+/=_-]+)/i);
if (hb) {
try {
var decoded = safeAtob(hb[1].replace(/-/g, '+').replace(/_/g, '/'));
if (/^https:\/\//i.test(decoded)) {
urls.push({ url: decoded, size: pageSize });
}
} catch (error) {
note('Could not decode HubCloud player URL: ' + String(error));
}
}
}

// PixelDrain mirrors are second priority: validate each one via
// the metadata API and append its direct URL (with its exact size)
// after HubCloud's.
for (var i = 0; i < pixelIds.length; i++) {
try {
var pixel = await resolvePixelDrain('https://pixeldrain.dev/u/' + pixelIds[i]);

urls.push({
url: pixel.url,
size: pixel.size || pageSize
});
} catch (error) {
note('PixelDrain mirror skipped: ' + String(error));
}
}

if (!urls.length) {
throw new Error('HubCloud direct link not found');
}

return urls;
}

// GDFlix pages do not expose a clean direct URL (their buttons lead
// to ad redirects), so only accept links that already look like
// direct media files.
function isGdflix(url) {
return /^https:\/\/(?:[A-Za-z0-9-]+\.)?gdflix\.[a-z]{2,10}\/file\/[A-Za-z0-9_-]+\/?(?:\?.*)?$/i.test(url || '');
}

async function resolveGdflix(shareUrl) {
var html = await get(shareUrl);

if (isArchiveFile(html)) {
throw new Error('Archive pack (ZIP) cannot be streamed');
}

var urls = [];
var re = /https?:\/\/[^\s"'<>]+\.(?:mp4|m3u8|mkv)(?:\?[^\s"'<>]*)?/gi;
var m;

while ((m = re.exec(html)) !== null) {
var u = decode(m[0]);
if (mediaUrl(u) && urls.indexOf(u) < 0) urls.push(u);
}

if (!urls.length) {
throw new Error('GDFlix direct link not found');
}

var gdSize = hubCloudSize(html);

return urls.map(function (url) {
return { url: url, size: gdSize };
});
}

// =====================================
// LOAD STREAMS
// =====================================

async function loadStreams(url, callback) {
try {
await ensureBase();

url = normalizeSiteUrl(url);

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
var archiveOnly = false;
var vdriveCandidates = [];
var gdflixCandidates = [];

function addStream(streamUrl, source, quality, headers, size) {
if (!streamUrl || seenStreams[streamUrl]) return;
seenStreams[streamUrl] = true;

// Show the size in the label the app prints, e.g.
// "HubCloud (720P, 710.02 MB)", and expose it as a field too for
// players that read StreamResult.size directly.
var label = source;

if (size && label.indexOf(size) < 0) {
label = /\)$/.test(label)
? label.replace(/\)$/, ', ' + size + ')')
: label + ' (' + size + ')';
}

found.push(new StreamResult({
url: streamUrl,
source: label,
quality: quality,
size: size,
headers: headers
}));
}

async function scan(page, depth, quality, size) {
if (seenPages[page] || depth > 3) {
return;
}

size = size || '';

seenPages[page] = true;

var html;

try {
html = await get(page);
} catch (error) {
failures++;

var host =
(page.match(/^https?:\/\/([^/]+)/i) || [])[1];

note(
'Host request failed: ' +
(host || 'unknown host') +
', step=' + depth +
', error=' + String(error)
);

return;
}

quality = qualityFrom(html, quality);

// HubCloud / GDFlix share pages are resolved to direct file URLs
// instead of being scanned for more links.
if (isHubCloud(page)) {
try {
var hubResults = await resolveHubCloud(page);
hubResults.forEach(function (entry) {
// PixelDrain mirrors returned by resolveHubCloud are second
// priority, after the HubCloud direct links.
var name = /^https:\/\/pixeldrain\.dev\/api\/file\//i.test(entry.url)
? 'PixelServer'
: 'HubCloud';

addStream(entry.url, name + ' (' + quality + ')', quality, null, entry.size || size);
});
} catch (error) {
if (/Archive pack/i.test(String(error))) {
archiveOnly = true;
} else {
failures++;
note('HubCloud resolve failed: ' + String(error));
}
}
return;
}

if (isPixelDrain(page)) {
try {
var pixel = await resolvePixelDrain(page);
addStream(pixel.url, 'PixelServer (' + quality + ')', quality, null, pixel.size || size);
} catch (error) {
if (/Archive pack/i.test(String(error))) {
archiveOnly = true;
} else {
note('PixelDrain resolve skipped: ' + String(error));
}
}
return;
}

if (isGdflix(page)) {
try {
var gdResults = await resolveGdflix(page);
gdResults.forEach(function (entry) {
addStream(entry.url, 'GDFlix (' + quality + ')', quality, null, entry.size || size);
});
} catch (error) {
if (/Archive pack/i.test(String(error))) {
archiveOnly = true;
} else {
// GDFlix usually needs a browser; HubCloud is the primary host.
note('GDFlix resolve skipped: ' + String(error));
}
}
return;
}

var links = linksWithQuality(html, page, quality);
var next = [];
var pixelCandidates = [];
// Only explicit V-Drive download buttons, not arbitrary navigation links.
var vdriveButtons = (html.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || []).filter(function (anchor) {
return /v\s*-?\s*drive/i.test(text(anchor));
}).map(function (anchor) {
return anchorHref(anchor, page);
});

if (isVcloud(page)) {
var tokenUrl = tokenPage(html, page);

if (tokenUrl) {
links.push({ url: tokenUrl, quality: quality });
}

// Some V-Cloud pages replace a placeholder PixelServer href using
// `var pxl = "..."; document.getElementById("pxl-1").href = pxl;`.
// Read only this constrained pattern; never execute remote scripts.
if (/document\.getElementById\s*\(\s*["']pxl-1["']\s*\)\s*\.href\s*=\s*pxl\s*;/i.test(html)) {
var pixelAssignment = html.match(/\b(?:var|let|const)\s+pxl\s*=\s*["'](https:\/\/pixeldrain\.dev\/u\/[A-Za-z0-9]+\/?)["']/i);
if (pixelAssignment) links.push({ url: pixelAssignment[1], quality: quality });
}
}

// FastDL embeds use a JavaScript redirect rather than an anchor.
// Read the constrained reurl assignment; never execute page scripts.
if (isFastDl(page)) {
var fastDlPage = fastDlRedirect(html);
if (fastDlPage) links.push({ url: fastDlPage, quality: quality });
}

links.forEach(function (entry) {
var link = entry.url;
var linkQuality = entry.quality || quality;

if (mediaUrl(link)) {
addStream(
link,
(isFastDl(page) ? 'G-Direct' : 'V-Cloud / Direct') + ' (' + linkQuality + ')',
linkQuality,
{ Referer: page },
entry.size || size
);
} else if (isVcloud(page) &&
/^https:\/\/pixeldrain\.dev\/u\/[A-Za-z0-9]+\/?(?:[?#].*)?$/i.test(link)) {
var pixelId = link.match(/^https:\/\/pixeldrain\.dev\/u\/([A-Za-z0-9]+)/i)[1];
if (pixelCandidates.indexOf(pixelId) < 0) pixelCandidates.push(pixelId);
} else if (isVDrive(link) && vdriveButtons.indexOf(link) >= 0) {
if (!vdriveCandidates.some(function (candidate) { return candidate.url === link; })) {
vdriveCandidates.push({ url: link, quality: linkQuality });
}
} else if (isGdflix(link)) {
// GDFlix is only a backup: HubCloud on the same page is preferred.
if (!gdflixCandidates.some(function (candidate) { return candidate.url === link; })) {
gdflixCandidates.push({ url: link, quality: linkQuality });
}
} else if (
depth < 3 &&
nextHost(link) &&
!seenPages[link] &&
next.indexOf(link) < 0
) {
next.push({ url: link, size: entry.size || size });
}
});

// V-Cloud pages can contain unrelated or dead PixelServer links.
// Validate each file using its small metadata response, never the video body.
await Promise.all(pixelCandidates.slice(0, 8).map(async function (id) {
try {
var infoUrl = 'https://pixeldrain.dev/api/file/' + id + '/info';
var response = await http_get(infoUrl, { 'Accept': 'application/json', 'User-Agent': DESKTOP_UA });
if (!response || response.status < 200 || response.status >= 300) return;
var info = JSON.parse(String(response.body || ''));
if (!info || info.success !== true || info.can_download === false ||
!/^video\//i.test(String(info.mime_type || ''))) return;
var pixelVideo = 'https://pixeldrain.dev/api/file/' + id;
addStream(pixelVideo, 'V-Cloud / PixelServer (' + quality + ')', quality, null, humanSize(info.size));
} catch (error) {
note('PixelServer metadata check failed: ' + String(error));
}
}));

var limited = next.slice(0, 8);

for (var i = 0; i < limited.length; i += 2) {
await Promise.all(
limited.slice(i, i + 2).map(function (entry) {
return scan(entry.url, depth + 1, quality, entry.size || size);
})
);
}
}

var initialQualityMatch = url.match(/[?&]quality=([^&]+)/i);
var initialQuality = initialQualityMatch
? decodeURIComponent(initialQualityMatch[1])
: 'Auto';

if (episodeLinks) {
var validLinks = episodeLinks.filter(function (entry) {
return entry && (nextHost(entry.url) || isVDrive(entry.url));
});

// Remove secondary mirrors before limiting, so they do not crowd out
// different qualities. Reserve one slot per quality before filling the rest.
if (validLinks.some(function (entry) { return isHubCloud(entry.url); })) {
validLinks = validLinks.filter(function (entry) { return !isGdflix(entry.url); });
}
var qualityFirst = [], remaining = [], seenQuality = {};
validLinks.forEach(function (entry) {
var key = String(entry.quality || 'Auto').toUpperCase();
if (!seenQuality[key]) {
seenQuality[key] = true;
qualityFirst.push(entry);
} else {
remaining.push(entry);
}
});
validLinks = qualityFirst.concat(remaining).slice(0, 8);

validLinks.forEach(function (entry) {
if (isVDrive(entry.url)) vdriveCandidates.push(entry);
});
await Promise.all(
validLinks.filter(function (entry) { return !isVDrive(entry.url); }).map(function (entry) {
return scan(entry.url, 0, String(entry.quality || 'Auto'), entry.size || '');
})
);
} else if (isVDrive(url)) {
vdriveCandidates.push({ url: url, quality: 'Auto' });
} else {
await scan(url, 0, initialQuality);
}

// GDFlix is tried only when HubCloud produced nothing.
if (!found.length && gdflixCandidates.length) {
var gdFallback = gdflixCandidates.slice(0, 4);
for (var g = 0; g < gdFallback.length; g++) {
try {
var gdResults = await resolveGdflix(gdFallback[g].url);
gdResults.forEach(function (entry) {
var label = String(gdFallback[g].quality || 'Auto');
addStream(entry.url, 'GDFlix (' + label + ')', label, null, entry.size || gdFallback[g].size || '');
});
} catch (error) {
if (/Archive pack/i.test(String(error))) {
archiveOnly = true;
} else {
note('GDFlix fallback failed: ' + String(error));
}
}
}
}

// Offer V-Drive after V-Cloud as a playback backup. Playback failures occur
// in the player after this function returns and cannot be detected here.
if (vdriveCandidates.length) {
var fallback = vdriveCandidates.slice(0, 8);
for (var j = 0; j < fallback.length; j++) {
try {
var video = await resolveVDrive(fallback[j].url);
var label = String(fallback[j].quality || 'Auto');
addStream(video, 'V-Drive (' + label + ')', label, null, fallback[j].size || '');
} catch (error) {
failures++;
note('V-Drive fallback failed: ' + String(error));
}
}
}

if (!found.length && archiveOnly) {
return callback({
success: false,
errorCode: 'UNKNOWN_ERROR',
message:
'These episodes are uploaded as a ZIP pack (multiple ' +
'episodes in one archive file), which cannot be streamed ' +
'in the app. Please download the ZIP from the website ' +
'to watch these episodes.'
});
}

if (!found.length && failures) {
return callback({
success: false,
errorCode: 'UNKNOWN_ERROR',
message:
'No direct stream found; a host page could not ' +
'be loaded. Browser verification or an unsupported ' +
'host may be required.'
});
}

// Nothing playable at all (typically a GDFliX-only post): report it
// instead of handing the player an empty list.
if (!found.length) {
return callback({
success: false,
errorCode: 'UNKNOWN_ERROR',
message:
'No playable stream found for this link. Try another ' +
'quality, or open the post on the website - GDFliX-only ' +
'files need a browser to unlock.'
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
function sourceRank(stream) {
var label = String(stream.source || '');
return /^V-Drive\b/i.test(label) ? 2 : /PixelServer/i.test(label) ? 1 : 0;
}
return sourceRank(a) - sourceRank(b);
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

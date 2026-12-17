(function () {
  "use strict";

  var API_BASE = "https://api.mxplayer.in/v1/web";
  var SITE_URL = "https://www.mxplayer.in";
  var IMAGE_CDN = "https://qqcdnpictest.mxplay.com/";
  var VIDEO_CDN = "https://d3sgzbosmwirao.cloudfront.net/";
  var USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
  var MAX_SEASONS = 20;
  var MAX_PAGES = 20;

  var HOME_SECTIONS = [
    {
      name: "Recently added: Watch for Free",
      sectionId: "ffd4a7663b952dcd7b203796721163e0",
      tabId: "87c3ddc974dcf12294e9412bec44b097",
      sectionName: "Recently Added"
    },
    {
      name: "Top 10: Watch for Free",
      sectionId: "8f0e63768da35e380ff82742186ca915",
      tabId: "08f8fce450d1ecf00efa820f611cf57b",
      sectionName: "Top 10"
    },
    {
      name: "Trending in VDesi: Watch for Free",
      sectionId: "08e5f8bc314c71dc9df1c5aab7b998a3",
      tabId: "2314f9c343fc26de17fe0541e83a49df",
      sectionName: "Trending Vdesi on MX"
    },
    {
      name: "Trending Movies: Watch for Free",
      sectionId: "466d1ea9ca5e047cdab7234cc1a40366",
      tabId: "08f8fce450d1ecf00efa820f611cf57b",
      sectionName: "Trending Movies"
    }
  ];

  var INDIAN_LANGUAGES = [
    "hi", "te", "ta", "ml", "kn", "bn", "mr", "pa", "gu", "or", "as", "ur", "bho", "raj", "kok", "mni", "doi", "sat", "ks", "sd", "sa", "ne"
  ];

  var manifestData = typeof manifest !== "undefined" && manifest ? manifest : {};
  var CONTENT_LANGUAGES = resolveContentLanguages(manifestData.languages);

  var REQUEST_HEADERS = {
    "User-Agent": USER_AGENT,
    Accept: "application/json, text/plain, */*",
    Referer: SITE_URL + "/"
  };

  var PLAYBACK_HEADERS = {
    "User-Agent": USER_AGENT,
    Referer: SITE_URL + "/"
  };

  var sessionUserId = null;

  function toErrorMessage(error) {
    if (error && typeof error.message === "string" && error.message) return error.message;
    return String(error);
  }

  function cleanDescription(value) {
    var s = String(value || "").trim();
    if (s.length > 1 && s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') {
      s = s.slice(1, -1).trim();
    }
    return s;
  }

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function isNonEmptyString(value) {
    return typeof value === "string" && value.trim() !== "";
  }

  function parseJsonSafe(value, fallback) {
    if (value && typeof value === "object") return value;
    try {
      return JSON.parse(String(value || ""));
    } catch (_) {
      return fallback;
    }
  }

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch (_) {
      return value;
    }
  }

  function addQuery(params, query) {
    var pairs = String(query || "").split("&");
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf("=");
      if (eq > 0) params[safeDecode(pairs[i].slice(0, eq))] = safeDecode(pairs[i].slice(eq + 1));
    }
    return params;
  }

  function capitalize(value) {
    var s = String(value || "");
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
  }

  function shortUrl(url) {
    return String(url || "").split("?")[0];
  }

  function uniqueStrings(list) {
    var out = [];
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var s = String(list[i] == null ? "" : list[i]).trim();
      if (s && !seen[s]) {
        seen[s] = true;
        out.push(s);
      }
    }
    return out;
  }

  function generateUuid() {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function getUserId() {
    if (!sessionUserId) sessionUserId = generateUuid();
    return sessionUserId;
  }

  function resolveContentLanguages(languages) {
    var codes = asArray(languages).filter(function (code) {
      return typeof code === "string" && /^[a-z]{2,3}$/i.test(code);
    }).map(function (code) {
      return code.toLowerCase();
    });
    var indian = [];
    var others = [];
    for (var i = 0; i < codes.length; i++) {
      if (INDIAN_LANGUAGES.indexOf(codes[i]) !== -1) indian.push(codes[i]);
      else others.push(codes[i]);
    }
    var ordered = uniqueStrings(indian.concat(others));
    return ordered.length ? ordered.join(",") : "hi,te,en";
  }

  function yearOf(dateStr) {
    var m = /^(\d{4})/.exec(String(dateStr || ""));
    return m ? parseInt(m[1], 10) : 0;
  }

  function dateOf(dateStr) {
    var m = /^(\d{4}-\d{2}-\d{2})/.exec(String(dateStr || ""));
    return m ? m[1] : "";
  }

  function minutesOf(seconds) {
    return seconds > 0 ? Math.round(seconds / 60) : 0;
  }

  function parseHeaders(rawHeaders) {
    var headers = {};
    if (!rawHeaders) return headers;
    if (typeof rawHeaders.forEach === "function") {
      rawHeaders.forEach(function (value, key) {
        headers[String(key).toLowerCase()] = value;
      });
      return headers;
    }
    for (var key in rawHeaders) {
      if (Object.prototype.hasOwnProperty.call(rawHeaders, key)) {
        headers[String(key).toLowerCase()] = rawHeaders[key];
      }
    }
    return headers;
  }

  function extractBody(res) {
    var candidates = [res.body, res.text, res.data];
    for (var i = 0; i < candidates.length; i++) {
      var candidate = candidates[i];
      if (typeof candidate === "string") return candidate;
      if (candidate && typeof candidate === "object") {
        try {
          return JSON.stringify(candidate);
        } catch (_) {}
      }
    }
    return "";
  }

  function normalizeResponse(res, url) {
    if (res == null) throw new Error("Empty response from " + shortUrl(url));
    if (typeof res === "string") return { status: 200, body: res, headers: {} };

    var status = 0;
    if (typeof res.status === "number") status = res.status;
    else if (typeof res.statusCode === "number") status = res.statusCode;
    else if (typeof res.code === "number") status = res.code;
    else if (res.body != null || res.text != null || res.data != null) status = 200;

    if (!status) {
      throw new Error("Request failed (" + (res.error || "no response") + "): " + shortUrl(url));
    }
    return { status: status, body: extractBody(res), headers: parseHeaders(res.headers) };
  }

  async function fetchRequest(url, method, headers, body, timeout) {
    var options = { method: method, headers: headers, redirect: "follow" };
    if (method !== "GET" && method !== "HEAD") options.body = body;

    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    if (controller) {
      options.signal = controller.signal;
      timer = setTimeout(function () {
        try {
          controller.abort();
        } catch (_) {}
      }, timeout || 20000);
    }

    try {
      var res = await fetch(url, options);
      var text = await res.text();
      return { status: res.status, body: text, headers: {} };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function httpRequest(url, options) {
    options = options || {};
    var method = String(options.method || "GET").toUpperCase();
    var headers = Object.assign({}, REQUEST_HEADERS, options.headers || {});
    var body = options.body == null ? "" : options.body;

    if (method === "GET" && typeof http_get === "function") {
      return normalizeResponse(await http_get(url, headers), url);
    }
    if (method === "POST" && typeof http_post === "function") {
      return normalizeResponse(await http_post(url, headers, body), url);
    }
    if (typeof fetch === "function") {
      return fetchRequest(url, method, headers, body, options.timeout);
    }
    throw new Error("No HTTP client available");
  }

  async function requestJson(url, options) {
    var res = await httpRequest(url, options);
    var data = parseJsonSafe(res.body, null);
    if (res.status >= 400 || data == null || typeof data !== "object") {
      var reason = data && data.message ? ": " + data.message : "";
      throw new Error("HTTP " + res.status + " from " + shortUrl(url) + reason);
    }
    return data;
  }

  function apiUrl(path, params) {
    var query = [
      "device-density=2",
      "userid=" + encodeURIComponent(getUserId()),
      "platform=com.mxplay.desktop",
      "content-languages=" + encodeURIComponent(CONTENT_LANGUAGES),
      "kids-mode-enabled=false"
    ];
    if (params) {
      for (var key in params) {
        if (Object.prototype.hasOwnProperty.call(params, key) && params[key] != null && params[key] !== "") {
          query.push(encodeURIComponent(key) + "=" + encodeURIComponent(params[key]));
        }
      }
    }
    return API_BASE + path + "?" + query.join("&");
  }

  function buildImageUrl(url) {
    var s = String(url || "").trim();
    if (!s) return "";
    if (/^https?:\/\//i.test(s)) return s;
    if (s.indexOf("//") === 0) return "https:" + s;
    return IMAGE_CDN + s.replace(/^\//, "");
  }

  function normalizeStreamUrl(url) {
    var s = String(url || "").trim();
    if (!s) return "";
    if (/^https?:\/\//i.test(s)) return s;
    if (s.indexOf("//") === 0) return "https:" + s;
    return VIDEO_CDN + s.replace(/^\//, "");
  }

  function findImage(list, types) {
    var entries = asArray(list);
    for (var t = 0; t < types.length; t++) {
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (entry && entry.type === types[t] && entry.url) return buildImageUrl(entry.url);
      }
    }
    return "";
  }

  function findImageMatching(list, keyword) {
    var entries = asArray(list);
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (entry && entry.url && String(entry.type || "").toLowerCase().indexOf(keyword) !== -1) {
        return buildImageUrl(entry.url);
      }
    }
    return "";
  }

  function getPoster(item) {
    if (!item) return "";
    return findImage(item.imageInfo, ["portrait_large", "portrait"]);
  }

  function getLandscape(item) {
    if (!item) return "";
    var titleImages = item.titleContentImageInfo;
    return (
      findImage(titleImages, ["banner_and_static_bg_desktop"]) ||
      findImageMatching(titleImages, "banner") ||
      findImage(item.imageInfo, ["bigpic", "landscape"])
    );
  }

  function getBanner(item) {
    return getLandscape(item) || getPoster(item);
  }

  function getLogo(item) {
    if (!item) return "";
    return (
      findImage(item.titleContentImageInfo, ["title_desktop"]) ||
      findImage(item.imageInfo, ["mx_original_show_logo_android"]) ||
      ""
    );
  }

  function isSeriesType(apiType) {
    var t = String(apiType || "").toLowerCase();
    return t === "tvshow" || t === "season" || t === "tvshow_season";
  }

  function mediaTypeOf(apiType) {
    return isSeriesType(apiType) ? "series" : "movie";
  }

  function itemFields(item) {
    if (!item || typeof item !== "object") return {};
    var landscape = getLandscape(item);
    var poster = getPoster(item) || landscape;
    return {
      title: item.title || "",
      description: cleanDescription(item.description),
      poster: poster,
      banner: landscape || poster,
      logo: getLogo(item),
      languages: asArray(item.languages),
      genres: asArray(item.genres),
      year: yearOf(item.releaseDate),
      rating: typeof item.rating === "number" && item.rating > 0 ? item.rating : 0,
      duration: minutesOf(item.duration)
    };
  }

  function isEmptyValue(value) {
    return (
      value == null ||
      value === "" ||
      value === 0 ||
      (Array.isArray(value) && value.length === 0)
    );
  }

  function mergeFields(base, override) {
    var keys = ["title", "description", "poster", "banner", "logo", "languages", "genres", "year", "rating", "duration"];
    var out = {};
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var value = override ? override[key] : null;
      if (isEmptyValue(value)) value = base ? base[key] : null;
      if (isEmptyValue(value)) value = key === "languages" || key === "genres" ? [] : key === "year" || key === "rating" || key === "duration" ? 0 : "";
      out[key] = value;
    }
    return out;
  }

  function buildTags(fields) {
    return uniqueStrings(asArray(fields.languages).concat(asArray(fields.genres)));
  }

  function commonItemOptions(fields) {
    var options = {
      title: fields.title || "Untitled",
      posterUrl: fields.poster || "",
      bannerUrl: fields.banner || fields.poster || "",
      type: "movie",
      description: fields.description || "",
      isAdult: fields.rating >= 18,
      tags: buildTags(fields)
    };
    if (fields.logo) options.logoUrl = fields.logo;
    if (fields.year) options.year = fields.year;
    if (fields.duration) options.duration = fields.duration;
    if (fields.rating) options.contentRating = fields.rating + "+";
    return options;
  }

  function buildCast(contributors) {
    if (typeof Actor !== "function") return [];
    var out = [];
    var seen = {};
    var list = asArray(contributors);
    for (var i = 0; i < list.length && out.length < 20; i++) {
      var person = list[i];
      if (!person || !person.name || seen[person.name]) continue;
      seen[person.name] = true;
      var options = { name: person.name };
      if (person.type) options.role = capitalize(person.type);
      var image = findImage(person.imageInfo, ["square", "bigpic", "portrait_large"]);
      if (image) options.image = image;
      out.push(new Actor(options));
    }
    return out;
  }

  function toMultimediaItem(item) {
    var fields = itemFields(item);
    var payload = {
      id: item.id || "",
      apiType: item.type || "",
      firstVideoId: item.firstVideo && item.firstVideo.id ? item.firstVideo.id : "",
      title: fields.title,
      description: fields.description,
      poster: fields.poster,
      banner: fields.banner,
      logo: fields.logo,
      languages: fields.languages,
      genres: fields.genres,
      year: fields.year,
      rating: fields.rating,
      duration: fields.duration
    };
    var options = commonItemOptions(fields);
    options.url = JSON.stringify(payload);
    options.type = mediaTypeOf(item.type);
    return new MultimediaItem(options);
  }

  var streamCache = {};
  var streamCacheSize = 0;

  function cacheStream(id, stream) {
    if (!id || !stream || typeof stream !== "object") return;
    if (!streamCache[id]) streamCacheSize++;
    streamCache[id] = stream;
    if (streamCacheSize > 2000) {
      streamCache = {};
      streamCacheSize = 0;
    }
  }

  function mapItems(items) {
    var out = [];
    var seen = {};
    var list = asArray(items);
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || !item.id || !item.title || seen[item.id]) continue;
      seen[item.id] = true;
      cacheStream(item.id, item.stream);
      out.push(toMultimediaItem(item));
    }
    return out;
  }

  function extractStreamLinks(stream) {
    var links = [];
    if (!stream || typeof stream !== "object") return links;
    var suffix = stream.drmProtect === true ? " (DRM)" : "";

    function add(raw, label) {
      if (!isNonEmptyString(raw)) return;
      var url = normalizeStreamUrl(raw);
      if (!url) return;
      for (var i = 0; i < links.length; i++) {
        if (links[i].url === url) return;
      }
      links.push({ url: url, label: label + suffix, kind: /\.mpd(\?|$)/i.test(url) ? "dash" : "hls" });
    }

    function addVariants(value, kind, provider) {
      if (!value) return;
      if (typeof value === "string") {
        add(value, provider + " " + kind);
        return;
      }
      if (typeof value !== "object") return;
      var names = { high: "High", main: "Main", base: "Base" };
      ["high", "main", "base"].forEach(function (quality) {
        if (typeof value[quality] === "string") {
          add(value[quality], provider + " " + kind + " (" + names[quality] + ")");
        }
      });
    }

    function addProvider(provider, name) {
      if (!provider || typeof provider !== "object") return;
      addVariants(provider.hls || provider.hlsUrl, "HLS", name);
      addVariants(provider.dash || provider.dashUrl, "DASH", name);
    }

    addProvider(stream, "MX Player");
    addProvider(stream.mxplay, "MX Player");
    addProvider(stream.thirdParty, "Third Party");
    addProvider(stream.altBalaji, "ALTBalaji");

    var reserved = { hls: 1, dash: 1, download: 1, mxplay: 1, thirdParty: 1, altBalaji: 1 };
    for (var key in stream) {
      if (!Object.prototype.hasOwnProperty.call(stream, key) || reserved[key]) continue;
      var candidate = stream[key];
      if (candidate && typeof candidate === "object" && (candidate.hls || candidate.dash || candidate.hlsUrl || candidate.dashUrl)) {
        addProvider(candidate, capitalize(key));
      }
    }

    return links.filter(function (link) {
      return link.kind === "hls";
    }).concat(links.filter(function (link) {
      return link.kind !== "hls";
    }));
  }

  function labelForUrl(url) {
    if (/\.m3u8(\?|$)/i.test(url)) return "MX Player HLS";
    if (/\.mpd(\?|$)/i.test(url)) return "MX Player DASH";
    return "MX Player";
  }

  function dedupeLinks(links) {
    var out = [];
    var seen = {};
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      if (!link || !link.url || seen[link.url]) continue;
      seen[link.url] = true;
      out.push(link);
    }
    return out;
  }

  function toStreamResults(links) {
    return dedupeLinks(links).map(function (link) {
      return new StreamResult({
        url: link.url,
        source: link.label,
        headers: PLAYBACK_HEADERS
      });
    });
  }

  function idFromPath(path) {
    var m = /([a-f0-9]{32})(?![\s\S]*[a-f0-9]{32})/i.exec(String(path || ""));
    return m ? m[1] : "";
  }

  function typeFromPath(path) {
    var s = String(path || "");
    var detail = /\/detail\/([a-z_]+)\//i.exec(s);
    if (detail) return detail[1].toLowerCase();
    if (/\/movie\//i.test(s)) return "movie";
    if (/\/show\/[^/]+\/season-[^/]+\//i.test(s)) return "episode";
    if (/\/show\//i.test(s)) return "tvshow";
    return "";
  }

  function splitAlt(value) {
    var s = String(value == null ? "" : value).trim();
    if (!s) return [];
    if (s.charAt(0) === "[") {
      var parsed = parseJsonSafe(s, null);
      if (Array.isArray(parsed)) {
        return parsed.filter(isNonEmptyString).map(function (entry) {
          return entry.trim();
        });
      }
    }
    if (s.indexOf("|") !== -1) {
      return s.split("|").map(function (part) {
        return part.trim();
      }).filter(isNonEmptyString);
    }
    return [s];
  }

  function legacyFields(meta) {
    if (!meta || typeof meta !== "object") return {};
    if ("apiType" in meta) return meta;
    var poster = buildImageUrl(meta.alternativeposter) || getPoster(meta) || buildImageUrl(meta.bigpic);
    return {
      title: meta.title || "",
      description: cleanDescription(meta.description),
      poster: poster,
      banner: getBanner(meta) || buildImageUrl(meta.bigpic) || poster,
      logo: getLogo(meta),
      languages: asArray(meta.languages),
      genres: [],
      year: 0,
      rating: 0,
      duration: 0
    };
  }

  function parsePayload(url) {
    var payload = {
      raw: typeof url === "string" ? url : JSON.stringify(url == null ? "" : url),
      id: "",
      apiType: "",
      firstVideoId: "",
      meta: {},
      legacy: { urls: [], stream: null }
    };

    var data = url;
    if (typeof url === "string") {
      var trimmed = url.trim();
      if (trimmed.charAt(0) === "{" || trimmed.charAt(0) === "[") {
        var parsed = parseJsonSafe(trimmed, null);
        if (parsed != null) data = parsed;
      }
    }

    if (Array.isArray(data)) {
      payload.legacy.urls = data.filter(isNonEmptyString);
      return payload;
    }

    if (data && typeof data === "object") {
      payload.id = data.id || idFromPath(data.shareUrl);
      payload.apiType = data.apiType || data.tvType || typeFromPath(data.shareUrl);
      payload.firstVideoId = data.firstVideoId || (data.firstVideo && data.firstVideo.id) || "";
      payload.meta = legacyFields(data);
      payload.legacy.stream = data.stream && typeof data.stream === "object" ? data.stream : null;
      payload.legacy.urls = splitAlt(data.alternativestream);
      return payload;
    }

    var text = String(data == null ? "" : data).trim();
    if (!text) return payload;
    if (/^https?:\/\//i.test(text)) {
      if (/\.(m3u8|mpd|mp4|mkv|webm)(\?|$)/i.test(text)) {
        payload.legacy.urls = [text];
      } else {
        payload.id = idFromPath(text);
        payload.apiType = typeFromPath(text);
      }
      return payload;
    }
    if (/^(video\/|\/)/i.test(text) || /\.(m3u8|mpd|mp4|mkv|webm)(\?|$)/i.test(text)) {
      payload.legacy.urls = [text];
      return payload;
    }
    if (/^[a-f0-9]{32}$/i.test(text)) {
      payload.id = text;
      return payload;
    }
    payload.id = idFromPath(text);
    payload.apiType = typeFromPath(text);
    return payload;
  }

  async function fetchVideoDetail(id, apiType) {
    var types = apiType ? [apiType] : ["movie", "episode"];
    var lastError = null;
    for (var i = 0; i < types.length; i++) {
      try {
        return await requestJson(apiUrl("/detail/video", { type: types[i], id: id }));
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError || new Error("Unable to load details for " + id);
  }

  async function fetchRecommendations(id, kind) {
    if (!id) return [];
    var series = kind === "series";
    var data = await requestJson(
      apiUrl(series ? "/detail/tab/tvshowrelated_shows" : "/detail/tab/movierecommended", {
        type: series ? "tv_show" : "movie",
        id: id,
        filterId: id
      })
    );
    return mapItems(data && data.items).slice(0, 12);
  }

  function extractSeasons(detail) {
    var seasons = [];
    var seen = {};

    function add(container) {
      if (!container || !container.id || seen[container.id]) return;
      seen[container.id] = true;
      seasons.push({
        id: container.id,
        sequence: typeof container.sequence === "number" ? container.sequence : 9999,
        title: String(container.title || "")
      });
    }

    var tabs = asArray(detail && detail.tabs);
    for (var i = 0; i < tabs.length; i++) {
      var tab = tabs[i];
      if (!tab) continue;
      var isEpisodesTab =
        tab.type === "tvshowepisodes" || String(tab.api || "").indexOf("tvshowepisodes") !== -1;
      if (!isEpisodesTab) continue;
      var containers = asArray(tab.containers);
      for (var j = 0; j < containers.length; j++) add(containers[j]);
    }

    var own = detail && detail.container;
    if (own && String(own.type || "") === "season") add(own);

    seasons.sort(function (a, b) {
      return a.sequence - b.sequence;
    });
    return seasons;
  }

  function seasonNumberOf(season, index) {
    var m = /(\d+)/.exec(season.title);
    return m ? parseInt(m[1], 10) : index + 1;
  }

  async function fetchSeasonEpisodes(seasonId) {
    var all = [];
    var seenIds = {};
    var next = null;
    var seenNext = {};
    var pages = 0;
    var items = [];

    do {
      var data = await requestJson(
        apiUrl("/detail/tab/tvshowepisodes", addQuery({ type: "season", id: seasonId, sortOrder: 0 }, next))
      );
      items = asArray(data && data.items);
      for (var k = 0; k < items.length; k++) {
        var episode = items[k];
        if (!episode || !episode.id || seenIds[episode.id]) continue;
        seenIds[episode.id] = true;
        all.push(episode);
      }

      next = isNonEmptyString(data && data.next) && !seenNext[data.next] ? data.next : null;
      if (next) seenNext[next] = true;
      pages++;
    } while (next && items.length && pages < MAX_PAGES);

    all.sort(function (a, b) {
      return (a && a.sequence ? a.sequence : 0) - (b && b.sequence ? b.sequence : 0);
    });
    return all;
  }

  function buildEpisode(episode, seasonNumber, episodeNumber, fallbackPoster) {
    var minutes = minutesOf(episode.duration);
    var options = {
      name: episode.title || "Episode " + episodeNumber,
      url: JSON.stringify({
        id: episode.id,
        apiType: "episode",
        title: episode.title || "",
        season: seasonNumber,
        episode: episodeNumber
      }),
      season: seasonNumber,
      episode: episodeNumber,
      description: episode.description || "",
      posterUrl: getPoster(episode) || getBanner(episode) || fallbackPoster || ""
    };
    if (minutes) {
      options.runtime = minutes;
      options.duration = minutes;
    }
    var airDate = dateOf(episode.releaseDate);
    if (airDate) options.airDate = airDate;
    return new Episode(options);
  }

  function legacyLinks(payload) {
    var links = [];
    for (var i = 0; i < payload.legacy.urls.length; i++) {
      var direct = normalizeStreamUrl(payload.legacy.urls[i]);
      if (direct) links.push({ url: direct, label: labelForUrl(direct) });
    }
    return links.concat(extractStreamLinks(payload.legacy.stream));
  }

  async function buildMovieItem(payload, detail, streams) {
    var fields = mergeFields(payload.meta, itemFields(detail));
    var recommendations = [];
    try {
      recommendations = await fetchRecommendations(payload.id || (detail && detail.id), "movie");
    } catch (_) {}

    var options = commonItemOptions(fields);
    options.url = payload.raw;
    options.type = "movie";
    options.streams = streams;
    options.episodes = [buildMovieEpisode(payload, fields, streams)];
    options.recommendations = recommendations;
    options.cast = buildCast(detail && detail.contributors);
    return new MultimediaItem(options);
  }

  function buildMovieEpisode(payload, fields, streams) {
    var minutes = fields.duration;
    var options = {
      name: fields.title || "Movie",
      url: payload.raw,
      season: 1,
      episode: 1,
      description: fields.description || "",
      posterUrl: fields.poster || "",
      streams: streams
    };
    if (minutes) {
      options.runtime = minutes;
      options.duration = minutes;
    }
    return new Episode(options);
  }

  async function findItemById(id, title) {
    var queries = uniqueStrings([
      String(title || "").trim(),
      String(title || "")
        .replace(/\(.*?\)/g, " ")
        .replace(/[:|\-\u2013,.&']/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    ]);
    for (var q = 0; q < queries.length; q++) {
      var data;
      try {
        data = await searchApi(queries[q]);
      } catch (_) {
        continue;
      }
      var sections = asArray(data && data.sections);
      for (var i = 0; i < sections.length; i++) {
        var items = asArray(sections[i] && sections[i].items);
        for (var j = 0; j < items.length; j++) {
          if (items[j] && items[j].id === id) return items[j];
        }
      }
    }
    return null;
  }

  async function buildSeriesItem(payload) {
    var showDetail = null;
    var seasons = [];

    if (payload.firstVideoId) {
      try {
        showDetail = await fetchVideoDetail(payload.firstVideoId, "episode");
        seasons = extractSeasons(showDetail);
      } catch (_) {}
    }
    if (!seasons.length && payload.id) {
      try {
        showDetail = await fetchVideoDetail(payload.id, "tvshow");
        seasons = extractSeasons(showDetail);
      } catch (_) {}
    }
    if (!seasons.length && payload.id) {
      try {
        var listed = await findItemById(payload.id, payload.meta && payload.meta.title);
        if (listed && listed.firstVideo && listed.firstVideo.id) {
          showDetail = await fetchVideoDetail(listed.firstVideo.id, "episode");
          seasons = extractSeasons(showDetail);
        }
      } catch (_) {}
    }

    if (!seasons.length) {
      throw new Error("Could not find episodes for this show. Please open it again from Home or Search.");
    }

    var showContainer = null;
    if (showDetail) {
      var parent = showDetail.container;
      if (parent && parent.container && parent.container.title) showContainer = parent.container;
      else if (String(showDetail.type || "") === "tvshow") showContainer = showDetail;
    }
    var fields = mergeFields(payload.meta, itemFields(showContainer));

    var selected = seasons.slice(0, MAX_SEASONS);
    var lists = await Promise.all(selected.map(function (season) {
      return fetchSeasonEpisodes(season.id).catch(function () {
        return [];
      });
    }));

    var counters = {};
    var episodes = [];
    for (var i = 0; i < selected.length; i++) {
      var seasonNumber = seasonNumberOf(selected[i], i);
      var offset = counters[seasonNumber] || 0;
      var list = lists[i];
      for (var j = 0; j < list.length; j++) {
        if (!list[j] || !list[j].id) continue;
        cacheStream(list[j].id, list[j].stream);
        episodes.push(buildEpisode(list[j], seasonNumber, offset + j + 1, fields.poster));
      }
      counters[seasonNumber] = offset + list.length;
    }

    if (!episodes.length) {
      throw new Error("MX Player returned no episodes for this show.");
    }

    var recommendations = [];
    try {
      recommendations = await fetchRecommendations(payload.id, "series");
    } catch (_) {}

    var options = commonItemOptions(fields);
    options.url = payload.raw;
    options.type = "series";
    options.episodes = episodes;
    options.recommendations = recommendations;
    return new MultimediaItem(options);
  }

  async function buildDetails(payload) {
    if (payload.id) {
      if (!isSeriesType(payload.apiType) && !payload.firstVideoId) {
        try {
          var detail = await fetchVideoDetail(payload.id, payload.apiType);
          if (!isSeriesType(detail.type)) {
            return buildMovieItem(
              payload,
              detail,
              toStreamResults(extractStreamLinks(detail.stream || streamCache[payload.id]))
            );
          }
          payload.apiType = detail.type;
          if (detail.firstVideo && detail.firstVideo.id) payload.firstVideoId = detail.firstVideo.id;
        } catch (e) {
          var saved = legacyLinks(payload);
          if (!saved.length) throw e;
          return buildMovieItem(payload, null, toStreamResults(saved));
        }
      }
      return buildSeriesItem(payload);
    }

    var links = legacyLinks(payload);
    if (links.length) return buildMovieItem(payload, null, toStreamResults(links));
    throw new Error("Unrecognised item url");
  }

  async function resolveStreams(payload) {
    var links = legacyLinks(payload);

    var id = payload.id;
    var apiType = payload.apiType;
    if (id && isSeriesType(apiType)) {
      id = payload.firstVideoId;
      apiType = "episode";
    }

    if (id) {
      var stream = streamCache[id];
      try {
        var detail = await fetchVideoDetail(id, apiType);
        stream = detail.stream || stream;
      } catch (e) {
        if (!stream) throw e;
      }
      links = links.concat(extractStreamLinks(stream));
      if (!links.length) {
        throw new Error(
          "MX Player returned no playable stream for this title. It may be region-locked or no longer available."
        );
      }
    }

    links = dedupeLinks(links);
    if (!links.length) throw new Error("No playable stream found for this item.");
    return toStreamResults(links);
  }

  /**
   * Loads the home screen categories.
   * @param {(res: { success: boolean, data?: any, errorCode?: string, message?: string }) => void} cb
   */
  async function getHome(cb) {
    var result;
    try {
      var settled = await Promise.all(HOME_SECTIONS.map(function (section) {
        return fetchSectionItems(section).then(function (items) {
          return { name: section.name, items: items, error: "" };
        }, function (e) {
          return { name: section.name, items: [], error: toErrorMessage(e) };
        });
      }));

      var data = {};
      var firstError = "";
      for (var i = 0; i < settled.length; i++) {
        if (settled[i].items.length) {
          data[settled[i].name] = settled[i].items;
        } else if (!firstError) {
          firstError = settled[i].error;
        }
      }
      if (!Object.keys(data).length) {
        throw new Error(firstError || "The MX Player API returned no content.");
      }

      result = { success: true, data: data };
    } catch (e) {
      result = { success: false, errorCode: "PARSE_ERROR", message: toErrorMessage(e) };
    }
    if (typeof cb === "function") cb(result);
    return result;
  }

  async function fetchSectionItems(section) {
    var firstError = null;
    try {
      var data = await requestJson(apiUrl("/list/" + section.sectionId));
      var items = mapItems(data && data.items);
      if (items.length) return items;
    } catch (e) {
      firstError = e;
    }
    try {
      var found = await findSectionItems(section);
      if (found.length) return found;
    } catch (e) {
      if (!firstError) firstError = e;
    }
    if (firstError) throw firstError;
    return [];
  }

  async function findSectionItems(section) {
    var wanted = String(section.sectionName || "").toLowerCase();
    var next = null;
    var pages = 0;
    var pageSize = 20;

    while (pages < 10) {
      pages++;
      var data = await requestJson(apiUrl("/home/tab/" + section.tabId, addQuery({ pageSize: pageSize }, next)));
      var body = data && data.data && typeof data.data === "object" ? data.data : data;
      var sections = asArray(body && body.sections);
      for (var i = 0; i < sections.length; i++) {
        if (String((sections[i] && sections[i].name) || "").toLowerCase() === wanted) {
          return mapItems(sections[i].items);
        }
      }
      next = isNonEmptyString(body && body.next) ? body.next : null;
      if (!next || !sections.length) break;
      pageSize = 4;
    }
    return [];
  }

  /**
   * Searches for media items.
   * @param {string} query
   * @param {(res: { success: boolean, data?: any, errorCode?: string, message?: string }) => void} cb
   */
  async function searchApi(query) {
    return requestJson(apiUrl("/search/resultv2", { query: query }), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
  }

  /**
   * Searches for media items.
   * @param {string} query
   * @param {(res: { success: boolean, data?: any, errorCode?: string, message?: string }) => void} cb
   */
  async function search(query, page, cb) {
    if (typeof page === "function") {
      cb = page;
      page = 1;
    }
    var result;
    try {
      var cleanQuery = String(query == null ? "" : query).trim();
      if (!cleanQuery) {
        result = { success: true, data: [] };
      } else {
        var data = await searchApi(cleanQuery);

        var raw = [];
        var sections = asArray(data && data.sections);
        for (var i = 0; i < sections.length; i++) {
          raw = raw.concat(asArray(sections[i] && sections[i].items));
        }
        if (!raw.length) raw = asArray(data && data.items);

        result = { success: true, data: mapItems(raw) };
      }
    } catch (e) {
      result = { success: false, errorCode: "SEARCH_ERROR", message: toErrorMessage(e) };
    }
    if (typeof cb === "function") cb(result);
    return result;
  }

  /**
   * Loads details for a specific media item.
   * @param {string} url
   * @param {(res: { success: boolean, data?: any, errorCode?: string, message?: string }) => void} cb
   */
  async function load(url, cb) {
    var result;
    try {
      result = { success: true, data: await buildDetails(parsePayload(url)) };
    } catch (e) {
      result = { success: false, errorCode: "LOAD_ERROR", message: toErrorMessage(e) };
    }
    if (typeof cb === "function") cb(result);
    return result;
  }

  /**
   * Resolves streams for a specific media item or episode.
   * @param {string} url
   * @param {(res: { success: boolean, data?: any, errorCode?: string, message?: string }) => void} cb
   */
  async function loadStreams(url, cb) {
    var result;
    try {
      result = { success: true, data: await resolveStreams(parsePayload(url)) };
    } catch (e) {
      result = { success: false, errorCode: "STREAM_ERROR", message: toErrorMessage(e) };
    }
    if (typeof cb === "function") cb(result);
    return result;
  }

  var root =
    typeof globalThis !== "undefined"
      ? globalThis
      : typeof self !== "undefined"
        ? self
        : typeof window !== "undefined"
          ? window
          : typeof global !== "undefined"
            ? global
            : this;

  root.getHome = getHome;
  root.loadHome = getHome;
  root.loadhome = getHome;
  root.search = search;
  root.load = load;
  root.loadStreams = loadStreams;
})();

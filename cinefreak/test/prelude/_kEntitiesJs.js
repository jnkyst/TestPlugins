
  class Actor    { constructor(p) { Object.assign(this, p); } }
  class Trailer  { constructor(p) { Object.assign(this, p); } }
  class NextAiring { constructor(p) { Object.assign(this, p); } }

  class MultimediaItem {
    constructor(params) {
      Object.assign(this, {
        type: 'movie', status: 'unknown', playbackPolicy: 'none',
        isAdult: false, streams: [], syncData: {}, ...params
      });
    }
  }
  class Episode {
    constructor(params) {
      Object.assign(this, {
        season: 0, episode: 0, dubStatus: 'none', playbackPolicy: 'none',
        streams: [], ...params
      });
    }
  }
  class StreamResult {
    constructor({ url, source, quality, headers, subtitles, drmKid, drmKey, licenseUrl }) {
      this.url = url; this.source = source || 'Auto'; this.quality = quality;
      this.headers = headers;
      this.subtitles = subtitles; this.drmKid = drmKid;
      this.drmKey = drmKey; this.licenseUrl = licenseUrl;
    }
  }
  globalThis.MultimediaItem = MultimediaItem;
  globalThis.Episode = Episode;
  globalThis.StreamResult = StreamResult;
  globalThis.Actor = Actor;
  globalThis.Trailer = Trailer;
  globalThis.NextAiring = NextAiring;

  var CloudStream = {
    getLanguage: function() { return "en"; },
    getRegion:   function() { return "US"; }
  };

  globalThis.solveCaptcha = function(siteKey, url) {
    return _dartAsyncCall('solve_captcha', { siteKey, url: url || "" });
  };

  globalThis.crypto = {
    decryptAES: function(data, key, iv, options) {
      return _dartAsyncCall('crypto_decrypt_aes', {
        data, key, iv, mode: (options && options.mode) || 'cbc'
      });
    },
    pbkdf2: function(password, salt, iterations, keyLength) {
      return _dartAsyncCall('crypto_pbkdf2', {
        password, salt, iterations: iterations || 10000, keyLength: keyLength || 32
      });
    }
  };

  globalThis.JSDOM = class JSDOM {
    constructor(html) {
      this._initPromise = _dartAsyncCall('dom_parse', { html }).then((id) => {
        this.window = { document: new JSDocument(id) };
        return this;
      });
    }
    async waitForInit() { return await this._initPromise; }
  };

  globalThis.parseHtml = async function(html) {
    const dom = new JSDOM(html);
    await dom.waitForInit();
    return dom.window.document;
  };

  class JSNode {
    constructor(nodeId, data) {
      this.nodeId = nodeId; this.data = data || {};
      this.textContent = this.data.textContent || "";
      this.innerHTML   = this.data.innerHTML   || "";
      this.outerHTML   = this.data.outerHTML   || "";
      this.tagName     = this.data.tagName     || "";
    }
    get className() { return this.getAttribute('class') || ""; }
    getAttribute(name) { return this.data.attributes ? this.data.attributes[name] : null; }
    querySelector(query) {
      var res = sendMessage('dom_query', JSON.stringify({ nodeId: this.nodeId, query, multi: false }));
      if (typeof res === 'string') res = JSON.parse(res);
      return res ? new JSNode(res.nodeId, res) : null;
    }
    querySelectorAll(query) {
      var res = sendMessage('dom_query', JSON.stringify({ nodeId: this.nodeId, query, multi: true }));
      if (typeof res === 'string') res = JSON.parse(res);
      return (res || []).map(d => new JSNode(d.nodeId, d));
    }
  }
  class JSDocument extends JSNode {
    constructor(id) { super(id, { nodeId: id }); }
    get body() { return this.querySelector('body'); }
  }

  globalThis.atob = function(str) {
    if (!str) return "";
    try {
      var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
      var output = ''; str = String(str).replace(/=+$/, '');
      for (var bc=0,bs,buffer,idx=0; buffer=str.charAt(idx++); ~buffer&&(bs=bc%4?bs*64+buffer:buffer, bc++%4)?output+=String.fromCharCode(255&bs>>(-2*bc&6)):0) {
        buffer=chars.indexOf(buffer);
      }
      return output;
    } catch(e) { return ""; }
  };
  globalThis.btoa = function(str) {
    if (!str) return "";
    try {
      var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
      var output = '';
      for (var block,charCode,bc=0,idx=0,map=chars; str.charAt(idx|0)||(map='=',idx%1); output+=map.charAt(63&block>>8-idx%1*8)) {
        charCode=str.charCodeAt(idx+=3/4);
        if (charCode>0xFF) throw new Error("'btoa' failed");
        block=block<<8|charCode;
      }
      return output;
    } catch(e) { return ""; }
  };

  globalThis.URL = class URL {
    constructor(url, base) {
      this.href = url;
      if (base) {
        if (!url.startsWith('http')) {
          var b = new URL(base);
          this.href = url.startsWith('/')
            ? b.origin + url
            : b.origin + b.pathname.substring(0, b.pathname.lastIndexOf('/')+1) + url;
        }
      }
      var m = this.href.match(/^([^:/?#]+:)?(\/\/([^/?#]*))?([^?#]*)?(\?([^#]*))?(#(.*))?/);
      if (!m) throw new Error("Invalid URL");
      this.protocol=m[1]||""; this.host=m[3]||"";
      this.pathname=m[4]||"/"; this.search=m[5]||""; this.hash=m[7]||"";
      var hp=this.host.split(':');
      this.hostname=hp[0]; this.port=hp[1]||"";
      this.origin=this.protocol+"//"+this.host;
    }
    toString() { return this.href; }
  };

  globalThis.nativeDomBatch = function(nodeId, queries) {
    var res = sendMessage('dom_query_batch', JSON.stringify({ nodeId, queries }));
    if (typeof res === 'string') res = JSON.parse(res);
    return res || [];
  };
  globalThis.nativeExtract = function(html, extractionMap) {
    return _dartAsyncCall('dom_parse_and_extract', { html, extract: extractionMap });
  };
  globalThis.nativeRegex = function(text, pattern, group, caseSensitive) {
    var res = sendMessage('regex_match_all', JSON.stringify({
      text, pattern, group: group || 0, caseSensitive: caseSensitive !== false
    }));
    if (typeof res === 'string') res = JSON.parse(res);
    return res || [];
  };
  globalThis.nativeJsonExtract = function(jsonStr, paths) {
    var res = sendMessage('json_extract', JSON.stringify({ json: jsonStr, paths }));
    if (typeof res === 'string') res = JSON.parse(res);
    return res || {};
  };
  // JSON.stringify, because both engine bindings JSON-decode the second
  // argument unconditionally (quickjs_runtime2.dart and jscore_runtime.dart).
  // Passing a bare string meant jsonDecode('hello') threw FormatException into
  // the plugin on QuickJS and returned undefined on JavaScriptCore - and when
  // the input happened to parse as JSON it was worse than either: the handler
  // hashed Dart's Map.toString() output, so nativeMd5('{"a":1}') returned
  // md5('{a: 1}'). A confident wrong hash, silently.
  //
  // No `|| ''` fallback: an empty-string hash is a wrong answer that a plugin
  // will send to a server. Let it be undefined so the plugin can tell.
  globalThis.nativeMd5    = function(input) { return sendMessage('crypto_md5',    JSON.stringify(String(input))); };
  globalThis.nativeSha256 = function(input) { return sendMessage('crypto_sha256', JSON.stringify(String(input))); };

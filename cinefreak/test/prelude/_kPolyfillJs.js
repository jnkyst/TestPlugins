
  var global = globalThis;
  var console = {
    log:  function(msg) { sendMessage('console_log',   JSON.stringify(msg)); },
    error:function(msg) { sendMessage('console_error', JSON.stringify(msg)); },
    warn: function(msg) { sendMessage('console_log', "WARN: " + JSON.stringify(msg)); }
  };
  function log(msg) { console.log(msg); }

  globalThis.executeCallback = function(id, result, error) {
    sendMessage('js_dispatch_callback', JSON.stringify({
      callbackId: id, result: result, error: error
    }));
  };

  const _dartAsyncRegistry = {};
  globalThis._resolveDartAsync = function(id, result, isError) {
    const cb = _dartAsyncRegistry[id];
    if (cb) {
      delete _dartAsyncRegistry[id];
      if (isError) cb.reject(result);
      else cb.resolve(result);
    }
  };

  function _dartAsyncCall(messageId, params) {
    return new Promise((resolve, reject) => {
      const id = "async_" + Math.random().toString(36).substr(2, 9);
      _dartAsyncRegistry[id] = { resolve, reject };
      sendMessage(messageId, JSON.stringify({ id: id, ...params }));
    });
  }

  function _dartHttp(method, url, headers, body) {
    if (method === 'POST' && typeof headers === 'object' && headers !== null && !body && (headers.body || headers.headers)) {
      body = headers.body; headers = headers.headers;
    }
    return _dartAsyncCall('http_request', { method, url, headers: headers || {}, body });
  }

  function _createHybridResponse(res) {
    if (typeof res !== 'object' || res === null) return res;
    var hybrid = new String(res.body || "");
    Object.defineProperty(hybrid, 'status',     { value: res.status,    enumerable: false });
    Object.defineProperty(hybrid, 'statusCode', { value: res.status,    enumerable: false });
    Object.defineProperty(hybrid, 'body',       { value: res.body,      enumerable: false });
    Object.defineProperty(hybrid, 'headers',    { value: res.headers,   enumerable: false });
    return hybrid;
  }

  globalThis.http_get = function(url, headers, cb) {
    return _dartHttp('GET', url, headers, null).then(function(res) {
      if (cb && typeof cb === 'function') cb(res);
      return res;
    });
  };
  globalThis.http_post = function(url, headers, body, cb) {
    return _dartHttp('POST', url, headers, body).then(function(res) {
      if (cb && typeof cb === 'function') cb(res);
      return res;
    });
  };
  globalThis.http_parallel = function(requests) {
    return _dartAsyncCall('http_parallel', { requests: requests });
  };
  globalThis.getAndUnpack = function(js) {
    return sendMessage('js_unpack', js);
  };
  globalThis.parse_html = function(html, selector, attr) {
    return _dartAsyncCall('parse_html', { html: html, selector: selector, attr: attr });
  };
  async function _fetch(url) { return await http_get(url, {}); }


  globalThis.timeout_registry = {};

  function setTimeout(callback, delay) {
    var id = "t_" + Date.now() + "_" + Math.random().toString(36).substr(2, 9);
    globalThis.timeout_registry[id] = function() {
      if (!globalThis.timeout_registry[id]) return;
      delete globalThis.timeout_registry[id];
      try { callback(); } catch (e) { console.error('Timeout error:', e); }
    };
    sendMessage('js_set_timeout', JSON.stringify({ id: id, delay: delay || 0 }));
    return id;
  }
  function clearTimeout(id) { if (id) delete globalThis.timeout_registry[id]; }
  function setInterval(cb, d) {
    var id = "i_" + Date.now() + "_" + Math.random().toString(36).substr(2, 9);
    var wrapper = function() {
      if (!globalThis.timeout_registry[id]) return;
      try { cb(); } catch (e) { console.error('Interval error:', e); }
      if (globalThis.timeout_registry[id]) {
        sendMessage('js_set_timeout', JSON.stringify({ id: id, delay: d || 0 }));
      }
    };
    globalThis.timeout_registry[id] = wrapper;
    sendMessage('js_set_timeout', JSON.stringify({ id: id, delay: d || 0 }));
    return id;
  }
  function clearInterval(id) { clearTimeout(id); }

  function setPreference(key, value) {
    sendMessage('set_storage', JSON.stringify({ key: key, value: value }));
  }
  function getPreference(key) {
    return _dartAsyncCall('get_storage', { key: key });
  }

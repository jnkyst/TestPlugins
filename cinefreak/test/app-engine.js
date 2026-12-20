#!/usr/bin/env node
'use strict';
/**
 * Runs plugin.js inside a faithful copy of the *app's* JS sandbox.
 *
 * The three preludes in test/prelude/ are the app's own strings, lifted
 * verbatim out of lib/core/extensions/engine/js_engine_worker.dart
 * (_kPolyfillJs, _kTimerJs, _kEntitiesJs). That matters because they define
 * the only globals a plugin may rely on: http_get/http_post, sendMessage,
 * _dartAsyncCall, console, setTimeout, MultimediaItem/Episode/StreamResult,
 * Trailer, solveCaptcha, JSDOM. Anything else — fetch, XMLHttpRequest,
 * localStorage — does not exist, and using it is a ReferenceError at runtime
 * that a hand-written stub would happily not notice.
 *
 * test/cli-sandbox.js models the CLI **only**; this models the app. When the
 * two disagree, this one is right.
 *
 *   node test/app-engine.js                    # load the saved Udta Teer page
 *   node test/app-engine.js load <url>
 *   node test/app-engine.js getHome
 *   node test/app-engine.js search "udta teer"
 *   node test/app-engine.js loadStreams <url>
 *   node test/app-engine.js --steps            # trace every step of load()
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PRELUDE = path.join(__dirname, 'prelude');

const logs = [];
const storage = new Map();
const timers = new Map();

function serialise(value) {
    return JSON.stringify(value === undefined ? null : value);
}

function buildContext({ captcha = 'mock_captcha_token' } = {}) {
    const ctx = vm.createContext({});

    // The host half of sendMessage: every bridge channel the prelude can emit.
    ctx.__hostSend = function hostSend(channel, payloadStr) {
        let payload;
        try {
            payload = JSON.parse(payloadStr);
        } catch (err) {
            logs.push([channel, payloadStr]);
            return;
        }

        const reply = (id, result, isError) => {
            vm.runInContext(
                `_resolveDartAsync(${JSON.stringify(id)}, ${serialise(result)}, ${!!isError})`,
                ctx
            );
        };

        switch (channel) {
            case 'http_request':
                httpRequest(payload).then(
                    (res) => reply(payload.id, res, false),
                    (err) => reply(payload.id, String(err), true)
                );
                return;

            case 'http_parallel':
                Promise.all((payload.requests || []).map(httpRequest)).then(
                    (res) => reply(payload.id, res, false),
                    (err) => reply(payload.id, String(err), true)
                );
                return;

            case 'solve_captcha':
                if (captcha === null) {
                    reply(payload.id, 'no solver in this environment', true);
                } else {
                    reply(payload.id, captcha, false);
                }
                return;

            case 'get_storage':
                reply(payload.id, storage.has(payload.key) ? storage.get(payload.key) : null, false);
                return;

            case 'set_storage':
                storage.set(payload.key, payload.value);
                return;

            case 'js_set_timeout':
                schedule(payload.id, payload.delay);
                return;

            case 'console_log':
            case 'console_error':
                logs.push([channel === 'console_error' ? 'error' : 'log', payload]);
                return;

            default:
                // Unknown bridge channels are the interesting ones: a plugin
                // asking for something the app does not implement.
                logs.push(['unknown:' + channel, payload]);
                return;
        }
    };

    function schedule(id, delay) {
        const handle = setTimeout(() => {
            timers.delete(id);
            vm.runInContext(
                `if (globalThis.timeout_registry && globalThis.timeout_registry[${JSON.stringify(id)}]) ` +
                `globalThis.timeout_registry[${JSON.stringify(id)}]();`,
                ctx
            );
        }, Math.min(Number(delay) || 0, 100));
        timers.set(id, handle);
    }

    // The app's wrapper publishes sendMessage into the plugin's realm; the
    // prelude then builds every other primitive (http_get, _dartAsyncCall,
    // console) on top of it.
    vm.runInContext(
        'globalThis.sendMessage = function (channel, payloadStr) { __hostSend(channel, String(payloadStr)); };',
        ctx,
        { filename: 'sendMessage-shim.js' }
    );

    for (const file of ['_kPolyfillJs.js', '_kTimerJs.js', '_kEntitiesJs.js']) {
        const code = fs.readFileSync(path.join(PRELUDE, file), 'utf8');
        vm.runInContext(code, ctx, { filename: file });
    }

    const plugin = fs.readFileSync(path.join(ROOT, 'plugin.js'), 'utf8');
    vm.runInContext(plugin, ctx, { filename: 'plugin.js' });

    return ctx;
}

async function httpRequest(payload) {
    const url = payload.url;
    const headers = Object.assign(
        { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 SkyStream' },
        payload.headers || {}
    );
    const res = await fetch(url, {
        method: payload.method || 'GET',
        headers,
        body: payload.method === 'POST' || payload.method === 'PUT' ? payload.body : undefined,
        redirect: 'follow',
        // a dead host must fail the harness, not hang it
        signal: AbortSignal.timeout(25000)
    });
    const body = await res.text();
    const out = {};
    res.headers.forEach((value, key) => { out[key] = value; });
    return { status: res.status, statusCode: res.status, headers: out, body };
}

function callInContext(ctx, expression, timeoutMs = 120000) {
    return Promise.race([
        vm.runInContext(expression, ctx),
        new Promise((_, reject) => setTimeout(
            () => reject(new Error('timed out after ' + timeoutMs + ' ms')), timeoutMs
        ))
    ]);
}

// getHome(cb) takes no argument; every other entry point is (input, cb).
const SINGLE_ARG = new Set(['getHome']);

function runfn(ctx, fn, arg) {
    const argLiteral = arg === undefined ? '' : JSON.stringify(arg);
    const callArgs = SINGLE_ARG.has(fn)
        ? 'function (res) { globalThis.__result = res; resolve(res); }'
        : (argLiteral
            ? argLiteral + ', function (res) { globalThis.__result = res; resolve(res); }'
            : 'undefined, function (res) { globalThis.__result = res; resolve(res); }');
    return callInContext(ctx, `
        new Promise(function (resolve) {
            globalThis.__result = undefined;
            try {
                ${fn}(${callArgs});
            } catch (e) {
                globalThis.__result = { success: false, thrown: (e && (e.message || e.stack)) || String(e) };
                resolve(globalThis.__result);
            }
        })
    `);
}

function summarise(res) {
    if (!res) return 'no response';
    if (res.success !== true) {
        return 'FAILURE ' + (res.errorCode || '') + ': ' + (res.message || res.thrown || '');
    }
    const data = res.data;
    if (Array.isArray(data)) {
        return data.length + ' item(s)\n' + data.map((d) => ' * ' + describe(d)).join('\n');
    }
    if (data && data.url && data.type) return describe(data);
    if (data && typeof data === 'object') {
        const cats = Array.isArray(data.categories) ? data.categories : null;
        if (cats) {
            return 'home: ' + cats.length + ' categor(ies)\n' + cats.map((c) =>
                ' * ' + (c.name || c.title || '?') + ': ' +
                ((c.items || c.contents || []).length) + ' item(s)').join('\n');
        }
        const keys = Object.keys(data);
        if (keys.length && keys.every((k) => Array.isArray(data[k]))) {
            return 'home: ' + keys.length + ' categor(ies)\n' +
                keys.map((k) => ' * ' + k + ': ' + data[k].length + ' item(s)').join('\n');
        }
        return 'object with keys: ' + keys.join(', ');
    }
    return describe(data);
}

function describe(d) {
    if (!d) return String(d);
    if (d.url && d.source !== undefined) {
        return '[' + (d.quality === undefined ? '-' : d.quality) + '] ' + d.source + ' | ' + d.url;
    }
    const bits = [d.type, d.title];
    if (d.episodes) bits.push(d.episodes.length + 'ep');
    if (d.streams) bits.push((d.streams.length || 0) + 'st');
    if (d.tags) bits.push('tags=' + d.tags.join('/'));
    if (d.trailers) bits.push(d.trailers.length + 'trailer');
    return bits.filter(Boolean).join(' | ');
}

async function main() {
    const argv = process.argv.slice(2);
    const fn = argv[0] || 'load';
    const arg = argv[1];
    const ctx = buildContext({ captcha: process.env.CAPTCHA === 'none' ? null : 'mock_captcha_token' });

    const started = Date.now();
    let res;
    try {
        res = await runfn(ctx, fn, arg);
    } catch (err) {
        console.log('\n--- ' + fn + '(' + (arg || '') + ') --- threw outside the callback');
        console.log(String(err && err.stack || err));
        process.exitCode = 1;
        return;
    }
    const ms = Date.now() - started;

    console.log('\n--- ' + fn + '(' + (arg || '') + ') --- ' + ms + ' ms');
    console.log(summarise(res));

    if (logs.length) {
        console.log('\nplugin output:');
        logs.slice(-40).forEach((l) => console.log('  [' + l[0] + '] ' + JSON.stringify(l[1])));
    }
    if (res && res.success !== true) process.exitCode = 1;
    // node keeps the vm's timer handles alive; nothing else is pending here
    process.exit(process.exitCode || 0);
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});

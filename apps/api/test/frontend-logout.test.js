'use strict';

// Bug G2: admin and super admin logouts were never recorded. logout() and logoutSA() sent the
// logout request with "Content-Type: application/json" and no body, which the server refuses
// (400 "Body cannot be empty when content-type is set to 'application/json'"), so the audit log
// had no logout and the sign-in session stayed open. Supervisor logout sent no content type and
// worked. Runs public/js/app.js in a minimal fake browser (same harness as frontend-fetch.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

// Absorbs any DOM access (createElement, classList, style, appendChild ...).
function fakeNode() {
  const fn = function () {};
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;
      if (prop === 'length') return 0;
      return fakeNode();
    },
    set() { return true; },
    apply() { return fakeNode(); }
  });
}

function loadApp(responses) {
  const store = new Map([['token', 'existing-session-token'], ['user', JSON.stringify({ role: 'ADMIN' })]]);
  const calls = [];
  const toasts = [];
  const location = { pathname: '/demo-org/hk/admin-dashboard', href: '', origin: 'http://localhost', search: '', hash: '' };
  const sandbox = {
    console,
    setTimeout: (fn) => setTimeout(fn, 0), // collapse waits so the test is fast
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams,
    FormData, Blob, Headers,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location,
    navigator: { userAgent: 'node-test', onLine: true },
    document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    fetch: async (url, opts = {}) => {
      calls.push({ url, method: (opts.method || 'GET').toUpperCase(), headers: opts.headers || {}, body: opts.body });
      const r = responses.shift() || { status: 200, body: { ok: true } };
      return new Response(JSON.stringify(r.body || {}), { status: r.status, headers: { 'content-type': 'application/json', ...(r.headers || {}) } });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  const App = sandbox.App;
  const realToast = App.toast;
  App.toast = (msg) => { toasts.push(msg); };
  return { App, store, calls, toasts, location, realToast };
}


// What the server accepts: a JSON content type only with a body.
const acceptable = (c) => !(String(c.headers['Content-Type'] || c.headers['content-type'] || '').includes('application/json') && (c.body == null || c.body === ''));

for (const fn of ['logout', 'logoutSA', 'logoutSup']) {
  test(`${fn}() sends a logout request the server accepts`, async () => {
    const { App, calls } = loadApp([]);
    App[fn]();
    await new Promise((r) => setTimeout(r, 10));
    const sent = calls.filter((c) => c.url.endsWith('/auth/logout'));
    assert.equal(sent.length, 1, 'one logout request');
    assert.equal(sent[0].method, 'POST');
    assert.ok(acceptable(sent[0]), `not refused for an empty JSON body: ${JSON.stringify(sent[0].headers)}`);
    assert.match(String(sent[0].headers.Authorization || ''), /^Bearer /, 'carries the session');
  });
}

'use strict';

// Browser-side behaviour of public/js/app.js fetch helpers, run in a
// sandbox with a minimal fake browser: 401 still logs the user out, but a
// 503 (temporary server problem) keeps the session and retries safe requests.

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
      calls.push({ url, method: (opts.method || 'GET').toUpperCase() });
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

test('503 on a GET keeps the session and retries until it succeeds', async () => {
  const { App, store, calls, location } = loadApp([
    { status: 503, body: { error: 'Service temporarily unavailable' }, headers: { 'retry-after': '0' } },
    { status: 503, body: { error: 'Service temporarily unavailable' }, headers: { 'retry-after': '0' } },
    { status: 200, body: { count: 3 } }
  ]);
  const data = await App.apiFetchJson('/notifications/unread-count');
  assert.deepEqual(data, { count: 3 });
  assert.equal(calls.length, 3);
  assert.equal(store.get('token'), 'existing-session-token', 'token kept');
  assert.equal(location.href, '', 'no redirect to login');
});

test('503 on a POST is not retried (no duplicate writes) and the session is kept', async () => {
  const { App, store, calls, location } = loadApp([{ status: 503, body: { error: 'Service temporarily unavailable' }, headers: { 'retry-after': '0' } }]);
  const res = await App.apiFetch('/cleaning-records', { method: 'POST', body: JSON.stringify({ a: 1 }) });
  assert.equal(res.status, 503);
  assert.equal(calls.length, 1);
  assert.equal(store.get('token'), 'existing-session-token');
  assert.equal(location.href, '');
});

test('401 still clears the session and redirects to login (unchanged)', async () => {
  const { App, store, location } = loadApp([{ status: 401, body: { error: 'Unauthorized' } }]);
  const res = await App.apiFetch('/notifications/unread-count');
  assert.equal(res, null);
  assert.equal(store.has('token'), false);
  assert.match(location.href, /admin-login/);
});

test('persistent 503 gives up after the retry budget, keeps the session', async () => {
  const many = Array.from({ length: 10 }, () => ({ status: 503, body: { error: 'x' }, headers: { 'retry-after': '0' } }));
  const { App, store, calls } = loadApp(many);
  const res = await App.apiFetch('/analytics/dashboard');
  assert.equal(res.status, 503);
  assert.equal(calls.length, 4, 'safe-method retry budget');
  assert.equal(store.get('token'), 'existing-session-token');
});

test('a big report waits for its turn while another one runs (REPORT_BUSY); any other 503 stops after 4 tries', async () => {
  const busy = () => ({ status: 503, body: { code: 'REPORT_BUSY' }, headers: { 'retry-after': '3' } });
  const waited = loadApp([...Array.from({ length: 8 }, busy), { status: 200, body: { report: 1 } }]);
  assert.equal((await waited.App.apiFetch('/nabh/preview')).status, 200);
  assert.equal(waited.calls.length, 9);
  const never = loadApp(Array.from({ length: 20 }, busy));
  assert.equal((await never.App.apiFetch('/nabh/preview')).status, 503);
  assert.equal(never.calls.length, 12, 'it gives up in the end');
  const down = loadApp(Array.from({ length: 8 }, () => ({ status: 503, body: {} })));
  assert.equal((await down.App.apiFetch('/analytics/dashboard')).status, 503);
  assert.equal(down.calls.length, 4);
});

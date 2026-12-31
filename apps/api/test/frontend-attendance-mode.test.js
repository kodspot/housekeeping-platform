'use strict';

// Master audit M18: when the hospital's attendance mode could not be loaded (a dead spot, the few
// seconds of a deploy), the phone took "basic" for the whole life of the page, so an advanced-mode
// hospital lost its selfie-or-reason rule for that visit. The last mode that really loaded is now
// remembered per hospital address and used instead, and the next call asks the server again.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

// Text the page writes into the fake document (toasts are built with innerHTML).
const written = [];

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
    set(_t, prop, value) { if (prop === 'innerHTML' || prop === 'textContent') written.push(String(value)); return true; },
    apply() { return fakeNode(); }
  });
}

function loadApp(responses, extra = {}) {
  const store = extra.store || new Map([['sup_token', 'sup-session-token'], ['sup_user', JSON.stringify({ id: 'sup-1', role: 'SUPERVISOR' })]]);
  const calls = [];
  const listeners = {};
  const toasts = [];
  const location = { pathname: '/city/hk/supervisor-attendance', href: '', origin: 'http://localhost', search: '', hash: '' };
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
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    fetch: async (url, opts = {}) => {
      calls.push({ url, method: (opts.method || 'GET').toUpperCase(), headers: opts.headers || {}, body: opts.body });
      const r = responses.shift() || { status: 200, body: { ok: true } };
      return new Response(JSON.stringify(r.body || {}), { status: r.status, headers: { 'content-type': 'application/json', ...(r.headers || {}) } });
    }
  };
  const { store: _s, ...rest } = extra;
  Object.assign(sandbox, rest);
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  const App = sandbox.App;
  const realToast = App.toast;
  App.toast = (msg) => { toasts.push(msg); };
  return { App, store, calls, toasts, location, realToast, listeners };
}





const me = (mode) => ({ status: 200, body: { id: 'sup-1', org: { attendanceMode: mode } } });
const down = { status: 503, body: { error: 'Service temporarily unavailable' }, headers: { 'retry-after': '0' } };

test('a failed load uses the last mode this hospital really had, not "basic"', async () => {
  const store = new Map([['sup_token', 't'], ['sup_user', JSON.stringify({ id: 'sup-1' })]]);
  const first = loadApp([me('advanced')], { store });
  assert.equal(await first.App.getAttendanceMode(), 'advanced');
  const later = loadApp([down, down, down, down], { store }); // a new page while the server is busy
  assert.equal(await later.App.getAttendanceMode(), 'advanced');
});

test('after a failed load the next call asks the server again', async () => {
  const store = new Map([['sup_token', 't'], ['sup_user', JSON.stringify({ id: 'sup-1' })]]);
  const app = loadApp([down, down, down, down, me('semi')], { store });
  assert.equal(await app.App.getAttendanceMode(), 'basic', 'nothing known yet: as before');
  assert.equal(await app.App.getAttendanceMode(), 'semi', 'asked again and got it');
});

test('a mode that loads is used as before', async () => {
  const app = loadApp([me('off')]);
  assert.equal(await app.App.getAttendanceMode(), 'off');
});

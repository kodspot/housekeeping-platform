'use strict';

// Master audit M17: when the phone went offline every page said "You are offline. Submissions will
// be queued." Only cleaning records, floor check-ins and room marks are kept on the phone
// (js/outbox.js); attendance, punches, tickets and everything else need the network. A supervisor
// who believed the message could leave the page and lose that work. Runs public/js/app.js in a
// minimal fake browser (same harness as frontend-fetch.test.js).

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

function loadApp(responses) {
  const store = new Map([['token', 'existing-session-token'], ['user', JSON.stringify({ role: 'ADMIN' })]]);
  const calls = [];
  const listeners = {};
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
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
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
  return { App, store, calls, toasts, location, realToast, listeners };
}



test('going offline says what is kept on the phone and what needs the network', () => {
  const { listeners } = loadApp([]);
  assert.ok(listeners.offline && listeners.offline.length, 'an offline handler is registered');
  written.length = 0;
  listeners.offline.forEach((fn) => fn());
  const said = written.join(' ');
  assert.ok(said.length > 0, 'a message was shown');
  assert.doesNotMatch(said, /Submissions will be queued/i, 'no promise that everything is queued');
  assert.match(said, /cleaning/i, 'names what is kept');
  assert.match(said, /network/i, 'says the rest needs the network');
});

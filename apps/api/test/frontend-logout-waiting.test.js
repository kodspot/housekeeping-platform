'use strict';

// Master audit M16: logging out gave no warning that cleaning records were still waiting on the
// phone. Records are sent only while the supervisor who made them is signed in (js/outbox.js), so
// after a logout (a shift change on a shared phone) they stayed unsent until that supervisor signed
// in again on the same phone. logoutSup() now tries to send them and asks before signing out.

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
  const store = new Map([['sup_token', 'sup-session-token'], ['sup_user', JSON.stringify({ id: 'sup-1', role: 'SUPERVISOR' })]]);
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
  Object.assign(sandbox, extra);
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  const App = sandbox.App;
  const realToast = App.toast;
  App.toast = (msg) => { toasts.push(msg); };
  return { App, store, calls, toasts, location, realToast, listeners };
}




const fakeOutbox = (items) => ({ sent: 0, all: async () => items, sendNow() { this.sent++; } });
const tick = () => new Promise((r) => setTimeout(r, 20));

test('with records waiting, logout asks first and keeps the session until answered', async () => {
  const outbox = fakeOutbox([
    { supervisorId: 'sup-1', status: 'waiting' }, { supervisorId: 'sup-1', status: 'failed' },
    { supervisorId: 'someone-else', status: 'waiting' }
  ]);
  const { App, store, location } = loadApp([], { Outbox: outbox });
  written.length = 0;
  App.logoutSup();
  await tick();
  assert.equal(store.get('sup_token'), 'sup-session-token', 'still signed in while the question is open');
  assert.equal(location.href, '', 'no redirect yet');
  assert.match(written.join(' '), /2 records/, 'counts only this supervisor\'s records');
  assert.match(written.join(' '), /not (sent|saved)/i);
  assert.equal(outbox.sent, 1, 'tries to send them first');
});

test('with nothing waiting, logout signs out at once (unchanged)', async () => {
  const { App, store, location } = loadApp([], { Outbox: fakeOutbox([{ supervisorId: 'someone-else', status: 'waiting' }]) });
  App.logoutSup();
  await tick();
  assert.equal(store.has('sup_token'), false);
  assert.match(location.href, /supervisor-login/);
});

test('pages without the outbox sign out at once (unchanged)', async () => {
  const { App, store } = loadApp([]);
  App.logoutSup();
  await tick();
  assert.equal(store.has('sup_token'), false);
});

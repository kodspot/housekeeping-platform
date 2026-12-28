'use strict';

// M35 follow-up: while a user must choose their own password, every API answers
// 403 { code: 'PASSWORD_CHANGE_REQUIRED' }. A page holding such a login (e.g. a login page that
// was open during the deploy) showed errors everywhere. It now ends the login like a 401, so the
// login page shows the "choose your own password" form. Other 403s are unchanged.
// Runs public/js/app.js in a minimal fake browser (same harness as frontend-logout.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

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

function loadApp(page, answer) {
  const store = new Map([['token', 'admin-token'], ['user', JSON.stringify({ role: 'ADMIN' })], ['sup_token', 'sup-token'], ['sup_user', '{}']]);
  const location = { pathname: `/demo-org/hk/${page}`, href: '', origin: 'http://localhost', search: '', hash: '' };
  const sandbox = {
    console, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location, navigator: { userAgent: 'node-test', onLine: true }, document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }), addEventListener() {},
    fetch: async () => new Response(JSON.stringify(answer), { status: 403, headers: { 'content-type': 'application/json' } })
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  sandbox.App.toast = () => {};
  return { App: sandbox.App, store, location };
}

const MUST_CHANGE = { error: 'Please choose your own password first.', code: 'PASSWORD_CHANGE_REQUIRED' };

test('admin page: "choose your own password first" ends the login and opens the login page', async () => {
  const { App, store, location } = loadApp('admin-dashboard', MUST_CHANGE);
  const res = await App.apiFetch('/analytics/dashboard');
  assert.equal(res, null);
  assert.equal(store.get('token'), undefined);
  assert.match(location.href, /admin-login/);
});

test('supervisor page: the same, to the supervisor login page', async () => {
  const { App, store, location } = loadApp('supervisor-scan', MUST_CHANGE);
  const res = await App.supFetch('/floor-check-ins/mine');
  assert.equal(res, null);
  assert.equal(store.get('sup_token'), undefined);
  assert.match(location.href, /supervisor-login/);
});

test('any other 403 is returned to the page as before, the login kept', async () => {
  const { App, store, location } = loadApp('admin-dashboard', { error: 'Forbidden' });
  const res = await App.apiFetch('/superadmin/organizations');
  assert.equal(res.status, 403);
  assert.equal(store.get('token'), 'admin-token');
  assert.equal(location.href, '');
});

'use strict';

// Supervisor screens never showed the hospital's logo: supervisor sign-in kept the hospital's
// name but not its logo, and supervisor pages only showed what the phone had kept (admin pages
// refresh name and logo from /auth/me on every page). Now sign-in keeps the logo, and supervisor
// pages take name and logo from the /auth/me answer the page already asks for to renew the photo
// token: no extra request (only when the photo token is missing or nearly used up).
// Runs public/js/app.js in a minimal fake browser (same harness as frontend-logout.test.js), and
// supervisor-login.html's own script in the page sandbox.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { openPage } = require('./page-sandbox');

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

// A supervisor phone: signed in, with what it kept in localStorage. me: the /auth/me answer.
function supervisorPage(kept, me) {
  const store = new Map([['sup_token', 'sup-login-token-0123456789'], ['sup_user', JSON.stringify({ id: 'u1', name: 'Sup' })], ...Object.entries(kept)]);
  const calls = [];
  const sandbox = {
    console, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname: '/demo/hk/supervisor-scan', href: '', origin: 'http://localhost', search: '', hash: '' },
    navigator: { userAgent: 'node-test', onLine: true },
    document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    fetch: async (url) => {
      calls.push(url);
      return new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  return { App: sandbox.App, store, calls };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const photo = (msLeft) => JSON.stringify({ t: 'pt', of: 'sup-login-token-0123456789'.slice(-16), until: Date.now() + msLeft });
const meAnswer = (org) => ({ id: 'u1', role: 'SUPERVISOR', org, photoToken: 'new-pt', photoTokenExpiresIn: 6 * 3600 });

test('supervisor page: the hospital\'s new logo and name come from the /auth/me answer it already asks for', async () => {
  const { App, store, calls } = supervisorPage({ orgName: 'Old Name' }, meAnswer({ name: 'Demo Night Hospital', logoUrl: '/images/uploads/o1/new.webp' }));
  App.initSupervisor();
  await settle();
  assert.deepEqual(calls.filter((u) => u.endsWith('/auth/me')).length, 1, 'one request');
  assert.equal(store.get('orgLogoUrl'), '/images/uploads/o1/new.webp');
  assert.equal(store.get('orgName'), 'Demo Night Hospital');
});

test('supervisor page: a logo the hospital removed is removed from the phone too', async () => {
  const { App, store } = supervisorPage({ orgName: 'Demo', orgLogoUrl: '/images/uploads/o1/old.webp' }, meAnswer({ name: 'Demo', logoUrl: null }));
  App.initSupervisor();
  await settle();
  assert.equal(store.has('orgLogoUrl'), false);
});

test('supervisor page with a fresh photo token: no request at all (pages stay as light as before)', async () => {
  const { App, calls } = supervisorPage({ orgName: 'Demo', photoToken: photo(5 * 3600000) }, meAnswer({ name: 'X', logoUrl: null }));
  App.initSupervisor();
  await settle();
  assert.deepEqual(calls, []);
});

// supervisor-login.html keepLogin: what the sign-in answer leaves on the phone.
function signIn(user) {
  const store = new Map([['orgLogoUrl', '/images/uploads/o1/stale.webp']]);
  const { page } = openPage('supervisor-login.html');
  page.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  page.keepLogin({ token: 't', user: { id: 'u1', name: 'Sup', orgId: 'o1', orgSlug: 'demo', orgName: 'Demo', ...user } });
  return store;
}

test('supervisor sign-in keeps the hospital logo, as admin sign-in does', () => {
  assert.equal(signIn({ orgLogoUrl: '/images/uploads/o1/logo.webp' }).get('orgLogoUrl'), '/images/uploads/o1/logo.webp');
  assert.equal(signIn({ orgLogoUrl: null }).has('orgLogoUrl'), false, 'hospital without a logo: none shown');
  assert.equal(signIn({}).get('orgLogoUrl'), '/images/uploads/o1/stale.webp', 'an answer without the field leaves the phone as it was');
});

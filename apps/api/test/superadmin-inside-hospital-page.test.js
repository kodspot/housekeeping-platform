'use strict';

// Review 28 Dec 2026: the super admin inside a hospital (Enter on the dashboard).
// - superadmin-logo-change-stale-topbar: the top bar kept the logo and name stored at Enter; the
//   /auth/me refresh every admin page makes changed only the hospital admin's keys.
// Runs public/js/app.js in a minimal fake browser (same harness as supervisor-logo.test.js).
// Owner review 29 Dec 2026 (requirement changed): the super admin has its own sign-in keys and
// "Enter" marks one tab (sessionStorage saOrg) instead of keys the whole browser shared, so the
// name and logo are now asserted in that tab mark. sign-ins-separate-page.test.js covers the rest.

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

// The owner's tab inside hospital org-a (what Enter stores). me(headers): the /auth/me answer.
// The browser's shared keys hold another hospital's own sign-in, which the owner's tab must not touch.
function ownerPage(me, kept = {}) {
  const store = new Map([
    ['sa_token', 'owner-login-token-0123456789'], ['sa_user', JSON.stringify({ id: 'sa', role: 'SUPER_ADMIN' })],
    ['orgName', 'Care Clinic'], ['orgLogoUrl', '/images/uploads/org-b/own.webp'], ['orgSlug', 'care'], ...Object.entries(kept)
  ]);
  const tab = new Map(kept.user ? [] : [['saOrg', JSON.stringify({ id: 'org-a', name: 'City', logoUrl: '/images/uploads/org-a/old.webp', slug: 'city' })]]);
  const calls = [];
  const sandbox = {
    console, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: (k) => (tab.has(k) ? tab.get(k) : null), setItem: (k, v) => tab.set(k, String(v)), removeItem: (k) => tab.delete(k) },
    location: { pathname: '/city/hk/admin-settings', href: '', origin: 'http://localhost', search: '', hash: '' },
    navigator: { userAgent: 'node-test', onLine: true },
    document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    fetch: async (url, opts = {}) => {
      const headers = opts.headers || {};
      calls.push({ url, headers });
      const body = url === '/api/auth/me' ? me(headers) : { ok: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  return { App: sandbox.App, store, calls, entered: () => JSON.parse(tab.get('saOrg')) };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const hospital = (id, name, logoUrl) => ({ id: 'sa', role: 'SUPER_ADMIN', orgId: null, org: { id, name, logoUrl, attendanceMode: 'advanced', enabledModules: ['hk', 'nursing'] } });

test('super admin inside a hospital: the top bar takes the hospital\'s current name and logo from /auth/me', async () => {
  const { App, store, entered } = ownerPage((h) => hospital(h['X-Org-Id'], 'City Hospital', '/images/uploads/org-a/new.webp'));
  App.initAdmin('admin-settings');
  await settle();
  assert.equal(entered().logoUrl, '/images/uploads/org-a/new.webp');
  assert.equal(entered().name, 'City Hospital');
  assert.equal(store.get('orgLogoUrl'), '/images/uploads/org-b/own.webp', 'the keys of the hospital signed in on this browser are not the owner\'s');
});

test('super admin: the hospital\'s attendance mode and modules come from /auth/me, not "basic" and ["hk"]', async () => {
  const { App } = ownerPage((h) => hospital(h['X-Org-Id'], 'City', null));
  assert.equal(await App.getAttendanceMode(), 'advanced');
  assert.deepEqual([...await App.getOrgModules()], ['hk', 'nursing']);
});

test('super admin: an answer for another hospital than the one this browser is inside changes nothing', async () => {
  const { App, store, entered } = ownerPage(() => hospital('org-b', 'Care Clinic', '/images/uploads/org-b/logo.webp'));
  App.initAdmin('admin-settings');
  await settle();
  assert.equal(entered().name, 'City');
  assert.equal(entered().logoUrl, '/images/uploads/org-a/old.webp');
  assert.equal(store.get('orgLogoUrl'), '/images/uploads/org-b/own.webp');
});

// superadmin-tabs-share-selected-hospital: every request read the hospital from the browser's
// shared storage, so a page left open in tab 1 (City) wrote to whichever hospital tab 2 entered
// last (Care), and showed empty lists once tab 2 opened the dashboard. A page now keeps the
// hospital it was opened for.
test('super admin: an open page keeps sending to its own hospital after another tab enters another one', async () => {
  const { App, calls } = ownerPage((h) => hospital(h['X-Org-Id'], 'City', null));
  App.initAdmin('admin-settings');
  // Tab 2 enters Demo Care Clinic, then goes back to the dashboard: both change only tab 2's own mark.
  await App.apiFetch('/settings/attendance.mode', { method: 'PUT', body: JSON.stringify({ value: 'off' }) });
  await App.apiFetch('/workers');
  const sent = calls.filter((c) => c.url === '/api/settings/attendance.mode' || c.url === '/api/workers');
  assert.equal(sent.length, 2);
  for (const c of sent) assert.equal(c.headers['X-Org-Id'], 'org-a', c.url);
});

test('hospital admin: no hospital header is sent (the server uses the account\'s own hospital)', async () => {
  const { App, calls } = ownerPage(() => ({ id: 'u', role: 'ADMIN', org: null }), { token: 'admin-token', user: JSON.stringify({ id: 'u', role: 'ADMIN' }) });
  App.initAdmin('admin-settings');
  await App.apiFetch('/workers');
  assert.equal(calls.find((c) => c.url === '/api/workers').headers['X-Org-Id'], undefined);
});

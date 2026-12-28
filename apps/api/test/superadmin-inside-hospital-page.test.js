'use strict';

// Review 28 Dec 2026: the super admin inside a hospital (Enter on the dashboard).
// - superadmin-logo-change-stale-topbar: the top bar kept the logo and name stored at Enter; the
//   /auth/me refresh every admin page makes changed only the hospital admin's keys.
// Runs public/js/app.js in a minimal fake browser (same harness as supervisor-logo.test.js).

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

// The owner's browser inside hospital org-a (what Enter stores). me(headers): the /auth/me answer.
function ownerPage(me, kept = {}) {
  const store = new Map([
    ['token', 'owner-login-token-0123456789'], ['user', JSON.stringify({ id: 'sa', role: 'SUPER_ADMIN' })],
    ['selectedOrgId', 'org-a'], ['selectedOrgName', 'City'], ['selectedOrgLogoUrl', '/images/uploads/org-a/old.webp'],
    ['orgName', 'City'], ['orgLogoUrl', '/images/uploads/org-a/old.webp'], ['orgSlug', 'city'], ...Object.entries(kept)
  ]);
  const calls = [];
  const sandbox = {
    console, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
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
  return { App: sandbox.App, store, calls };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const hospital = (id, name, logoUrl) => ({ id: 'sa', role: 'SUPER_ADMIN', orgId: null, org: { id, name, logoUrl, attendanceMode: 'advanced', enabledModules: ['hk', 'nursing'] } });

test('super admin inside a hospital: the top bar takes the hospital\'s current name and logo from /auth/me', async () => {
  const { App, store } = ownerPage((h) => hospital(h['X-Org-Id'], 'City Hospital', '/images/uploads/org-a/new.webp'));
  App.initAdmin('admin-settings');
  await settle();
  assert.equal(store.get('selectedOrgLogoUrl'), '/images/uploads/org-a/new.webp');
  assert.equal(store.get('selectedOrgName'), 'City Hospital');
  assert.equal(store.get('orgLogoUrl'), '/images/uploads/org-a/new.webp');
});

test('super admin: the hospital\'s attendance mode and modules come from /auth/me, not "basic" and ["hk"]', async () => {
  const { App } = ownerPage((h) => hospital(h['X-Org-Id'], 'City', null));
  assert.equal(await App.getAttendanceMode(), 'advanced');
  assert.deepEqual([...await App.getOrgModules()], ['hk', 'nursing']);
});

test('super admin: an answer for another hospital than the one this browser is inside changes nothing', async () => {
  const { App, store } = ownerPage(() => hospital('org-b', 'Care Clinic', '/images/uploads/org-b/logo.webp'));
  App.initAdmin('admin-settings');
  await settle();
  assert.equal(store.get('selectedOrgName'), 'City');
  assert.equal(store.get('selectedOrgLogoUrl'), '/images/uploads/org-a/old.webp');
  assert.equal(store.get('orgLogoUrl'), '/images/uploads/org-a/old.webp');
});

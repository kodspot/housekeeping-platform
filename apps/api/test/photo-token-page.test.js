'use strict';

// Master audit M32: App.imgUrl put the user's full 24-hour sign-in into every photo address
// (?token=), so a copied photo link handed over the session. Photo addresses now carry the
// photo token (lib/photo-token.js) kept from the sign-in answer or /auth/me; only without one
// (a session from before this change) the sign-in itself, as before.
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

const LOGIN = 'header.payload.sign-in-signature-1234567890';
const OTHER_LOGIN = 'header.payload.another-signature-0987654321';

// me: what /api/auth/me answers (null: a failed answer), with meHeaders.
function loadApp({ store = new Map([['token', LOGIN]]), me = null, meHeaders = {} } = {}) {
  const calls = [];
  const sandbox = {
    console, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname: '/demo/hk/admin-dashboard', href: '', origin: 'http://localhost', search: '', hash: '' },
    navigator: { userAgent: 'node-test', onLine: true },
    document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    fetch: async (url, opts = {}) => {
      calls.push({ url, headers: opts.headers || {} });
      const body = url === '/api/auth/me' ? me : { ok: true };
      return new Response(JSON.stringify(body || {}), { status: body ? 200 : 401, headers: { 'content-type': 'application/json', ...(url === '/api/auth/me' ? meHeaders : {}) } });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  return { App: sandbox.App, store, calls };
}

const tokenOf = (url) => new URL(url, 'http://x').searchParams.get('token');
const settle = () => new Promise((r) => setTimeout(r, 20));
const PHOTO = 'photo.only.token';

test('M32: a photo address carries the photo token from the sign-in answer, not the sign-in', async () => {
  const { App } = loadApp();
  App.keepPhotoToken(LOGIN, { token: LOGIN, photoToken: PHOTO, photoTokenExpiresIn: 6 * 3600 });
  const url = App.imgUrl('/images/uploads/org-1/a.webp');
  assert.equal(url.split('?')[0], '/api/images/uploads/org-1/a.webp');
  assert.equal(tokenOf(url), PHOTO);
  assert.ok(!url.includes(LOGIN), 'the sign-in is not in the address');
});

test('M32: without a photo token (signed in before this change) the sign-in is used once, and one is asked for', async () => {
  const { App, calls } = loadApp({ me: { id: 'u1', photoToken: PHOTO, photoTokenExpiresIn: 6 * 3600 } });
  assert.equal(tokenOf(App.imgUrl('/images/uploads/org-1/a.webp')), LOGIN, 'photos still open meanwhile (rule 6)');
  assert.equal(tokenOf(App.imgUrl('/images/uploads/org-1/b.webp')), LOGIN);
  await settle();
  const asked = calls.filter((c) => c.url === '/api/auth/me');
  assert.equal(asked.length, 1, 'asked once');
  assert.equal(asked[0].headers.Authorization, 'Bearer ' + LOGIN);
  assert.equal(tokenOf(App.imgUrl('/images/uploads/org-1/c.webp')), PHOTO);
});

test('M32: a photo token kept for another sign-in on this phone is not used', async () => {
  const store = new Map([['token', LOGIN]]);
  loadApp({ store }).App.keepPhotoToken(OTHER_LOGIN, { photoToken: PHOTO, photoTokenExpiresIn: 6 * 3600 });
  assert.equal(tokenOf(loadApp({ store }).App.imgUrl('/images/uploads/org-1/a.webp')), LOGIN);
});

test('M32: a photo token about to run out is still used while a new one is asked for', async () => {
  const store = new Map([['token', LOGIN]]);
  loadApp({ store }).App.keepPhotoToken(LOGIN, { photoToken: PHOTO, photoTokenExpiresIn: 600 });
  const page = loadApp({ store, me: { photoToken: 'photo.token.new', photoTokenExpiresIn: 6 * 3600 } });
  assert.equal(tokenOf(page.App.imgUrl('/images/uploads/org-1/a.webp')), PHOTO);
  await settle();
  assert.equal(tokenOf(page.App.imgUrl('/images/uploads/org-1/a.webp')), 'photo.token.new');
});

test('M32: a photo token from an answer the phone kept offline is not kept (it may be over)', async () => {
  const page = loadApp({ me: { photoToken: PHOTO, photoTokenExpiresIn: 6 * 3600 }, meHeaders: { 'X-Kept-At': String(Date.now() - 86400000) } });
  page.App.imgUrl('/images/uploads/org-1/a.webp');
  await settle();
  assert.equal(tokenOf(page.App.imgUrl('/images/uploads/org-1/a.webp')), LOGIN);
  assert.equal(page.store.has('photoToken'), false);
});

test('M32: an expired photo token is not used', async () => {
  const store = new Map([['token', LOGIN], ['photoToken', JSON.stringify({ t: PHOTO, of: LOGIN.slice(-16), until: Date.now() - 1000 })]]);
  assert.equal(tokenOf(loadApp({ store }).App.imgUrl('/images/uploads/org-1/a.webp')), LOGIN);
});

test('M32: signing out forgets the photo token', async () => {
  for (const fn of ['logout', 'logoutSA', 'logoutSup']) {
    const store = new Map([['token', LOGIN], ['sup_token', LOGIN]]);
    const { App } = loadApp({ store });
    App.keepPhotoToken(LOGIN, { photoToken: PHOTO, photoTokenExpiresIn: 6 * 3600 });
    await App[fn]();
    assert.equal(store.has('photoToken'), false, fn);
  }
});

test('M32: addresses that are not photos are unchanged', () => {
  const { App } = loadApp();
  assert.equal(App.imgUrl('https://example.org/logo.png'), 'https://example.org/logo.png');
  assert.equal(App.imgUrl(''), '');
});

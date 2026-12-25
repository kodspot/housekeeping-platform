'use strict';

// Master audit M9: the scan and cleaning screens' look-ups are now kept on the phone (module
// service worker, cache "kodspot-answers") so a room opens without network. They belong to the
// person signed in: on a shared phone another supervisor must never see them, so they are
// cleared whenever someone signs in or out. Runs public/js/app.js in a minimal fake browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

const fakeNode = () => new Proxy(function () {}, {
  get: (_t, prop) => (prop === Symbol.toPrimitive ? () => '' : prop === 'then' ? undefined : prop === 'length' ? 0 : fakeNode()),
  set: () => true,
  apply: () => fakeNode()
});

// One phone: localStorage and the caches stay between page loads.
function phone() {
  const store = new Map();
  const deleted = [];
  return {
    store,
    deleted,
    async open(pathname) {
      const sandbox = {
        console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
        Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
        localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        location: { pathname, href: '', origin: 'http://localhost', search: '', hash: '' },
        navigator: { userAgent: 'node-test', onLine: true },
        caches: { delete: async (name) => { deleted.push(name); return true; } },
        document: fakeNode(),
        matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
        addEventListener() {},
        fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      };
      sandbox.window = sandbox;
      sandbox.self = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
      await new Promise((r) => setTimeout(r, 10));
      return sandbox.App;
    },
    signIn(id, n = 1) { store.set('sup_token', 'token-' + id + '-' + n); store.set('sup_user', JSON.stringify({ id, name: id })); },
    signOut() { store.delete('sup_token'); store.delete('sup_user'); }
  };
}

test('kept answers are cleared when a supervisor signs in, and not again on the next pages', async () => {
  const p = phone();
  p.signIn('sup-a');
  await p.open('/city/hk/supervisor-scan');
  assert.deepEqual(p.deleted, ['kodspot-answers'], 'first page after signing in');
  await p.open('/city/hk/supervisor-clean');
  await p.open('/city/hk/supervisor-scan');
  assert.deepEqual(p.deleted, ['kodspot-answers'], 'the same person: kept');
});

test('the same supervisor signing in again clears them: answers of an older sign-in are never served again', async () => {
  const p = phone();
  p.signIn('sup-a', 1);
  await p.open('/city/hk/supervisor-scan');
  p.signIn('sup-a', 2); // the next morning: a new 24-hour sign-in, same person
  await p.open('/city/hk/supervisor-scan');
  assert.equal(p.deleted.length, 2, 'cleared again, so they do not pile up on the phone');
});

test('signing out, and another supervisor signing in on the same phone, clear them', async () => {
  const p = phone();
  p.signIn('sup-a');
  await p.open('/city/hk/supervisor-scan');
  p.signOut(); // as logoutSup() and a refused session (401) do
  await p.open('/city/hk/supervisor-login');
  assert.equal(p.deleted.length, 2, 'signed out');
  p.signIn('sup-b');
  await p.open('/city/hk/supervisor-scan');
  assert.equal(p.deleted.length, 3, 'another supervisor');
  assert.ok(p.deleted.every((name) => name === 'kodspot-answers'), 'only the kept answers');
});

test('an admin signing in on a supervisor\'s phone clears them too', async () => {
  const p = phone();
  p.signIn('sup-a');
  await p.open('/city/hk/supervisor-scan');
  p.store.set('token', 'admin-token');
  p.store.set('user', JSON.stringify({ id: 'admin-1', role: 'ADMIN' }));
  await p.open('/city/hk/admin-dashboard');
  assert.equal(p.deleted.length, 2);
});

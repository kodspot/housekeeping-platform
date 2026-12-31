'use strict';

// Owner review 29 Dec 2026, issue 7 (BUGS.md Q9): the admin header's links moved on every page.
// "AI Assistant" and "NABH" were added a moment after the page was drawn (when the server had
// answered), pushing Audit Logs and Settings aside, and the Attendance link left as late where
// attendance is off. The menu is now drawn at once from what the hospital had on the last page,
// and changes only when the server's answer differs.
// Runs public/js/app.js in a small pretend browser that keeps what the menu was given.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'design-system.css'), 'utf8');

// answers: { ai, nabh, mode } as the server gives them; null = no answer (network).
function openAdminPage(answers, kept = {}) {
  const store = new Map([['token', 'admin-token'], ['user', JSON.stringify({ id: 'a1', name: 'Kiran', role: 'ADMIN', orgSlug: 'city' })], ...Object.entries(kept)]);
  const drawn = []; // every menu the page drew, as lists of link labels
  const absorb = () => new Proxy(function () {}, {
    get(_t, prop) { return prop === Symbol.toPrimitive ? () => '' : prop === 'then' ? undefined : prop === 'length' ? 0 : absorb(); },
    set() { return true; }, apply() { return absorb(); }
  });
  const nav = new Proxy({}, {
    get: (t, p) => (p in t ? t[p] : absorb()),
    set(t, p, v) { t[p] = v; if (p === 'innerHTML') drawn.push([...String(v).matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1])); return true; }
  });
  const document = new Proxy({ getElementById: (id) => (id === 'topbar-nav' ? nav : absorb()) }, { get: (t, p) => (p in t ? t[p] : absorb()) });
  const body = (url) => {
    if (!answers) return null;
    if (url === '/api/ai/status') return { enabled: answers.ai };
    if (url === '/api/nabh/status') return { enabled: answers.nabh };
    if (url === '/api/auth/me') return { id: 'a1', role: 'ADMIN', org: { id: 'o1', slug: 'city', name: 'City', attendanceMode: answers.mode || 'basic', enabledModules: ['hk'] } };
    return {};
  };
  const sandbox = {
    console: { ...console, warn() {} }, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: () => 0, clearInterval() {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { if (store.has('__refuse__') && k.startsWith('navExtras:')) throw new Error('QuotaExceededError'); store.set(k, String(v)); }, removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname: '/city/hk/admin-workers', href: '', search: '', hash: '', replace() {} }, navigator: { userAgent: 'node-test', onLine: true },
    document, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {},
    fetch: async (url) => {
      const b = body(url);
      if (b === null) throw new Error('offline');
      return new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  sandbox.App.toast = () => {};
  sandbox.App.initAdmin('admin-workers');
  return { drawn, store, settle: () => new Promise((r) => setTimeout(r, 30)) };
}

const BASE = ['Dashboard', 'Analytics', 'Locations', 'Workers', 'Supervisors', 'Cleaning', 'Tickets', 'Attendance', 'Work Shifts', 'Audit Logs', 'Settings'];
const FULL = ['Dashboard', 'Analytics', 'Locations', 'Workers', 'Supervisors', 'Cleaning', 'Tickets', 'Attendance', 'Work Shifts', 'AI Assistant', 'NABH', 'Audit Logs', 'Settings'];

test('first page in a hospital: the menu is drawn, then completed once the server has answered, and remembered', async () => {
  const page = openAdminPage({ ai: true, nabh: true });
  assert.deepEqual(page.drawn[0], BASE);
  await page.settle();
  assert.deepEqual(page.drawn[page.drawn.length - 1], FULL);
  assert.deepEqual(JSON.parse(page.store.get('navExtras:city')), { ai: true, nabh: true, attendanceOff: false });
});

test('every page after that: the whole menu is there at once and never moves', async () => {
  const kept = { 'navExtras:city': JSON.stringify({ ai: true, nabh: true, attendanceOff: false }) };
  const page = openAdminPage({ ai: true, nabh: true }, kept);
  assert.deepEqual(page.drawn, [FULL], 'complete when the page is drawn');
  await page.settle();
  assert.deepEqual(page.drawn, [FULL], 'not drawn again when the answers agree');
});

test('attendance off: the Attendance link is absent from the first moment', async () => {
  const page = openAdminPage({ ai: false, nabh: true, mode: 'off' }, { 'navExtras:city': JSON.stringify({ ai: false, nabh: true, attendanceOff: true }) });
  await page.settle();
  assert.equal(page.drawn.length, 1);
  assert.ok(!page.drawn[0].includes('Attendance'));
  assert.ok(page.drawn[0].includes('NABH') && !page.drawn[0].includes('AI Assistant'));
});

test('the owner switches a module off: the menu follows on the next page', async () => {
  const page = openAdminPage({ ai: false, nabh: true }, { 'navExtras:city': JSON.stringify({ ai: true, nabh: true, attendanceOff: false }) });
  assert.deepEqual(page.drawn[0], FULL);
  await page.settle();
  assert.ok(!page.drawn[page.drawn.length - 1].includes('AI Assistant'));
});

test('no answer from the server (weak network): the remembered menu stays', async () => {
  const page = openAdminPage(null, { 'navExtras:city': JSON.stringify({ ai: true, nabh: true, attendanceOff: false }) });
  await page.settle();
  assert.deepEqual(page.drawn, [FULL]);
});

test('the row is measured on each computer: tighter steps, then the menu button', () => {
  // Fonts differ between computers, so no fixed width is trusted (the browser test
  // admin-menu-fits.spec.js measures the result at ten widths).
  assert.match(SOURCE, /function _fitAdminNav\(\)/);
  for (const step of ['nav-tight', 'nav-tighter', 'nav-menu']) assert.match(CSS, new RegExp('\\.topbar-admin\\.' + step + ' '), step);
  assert.match(CSS, /@media \(max-width: 1024px\) \{\s*\.nav-toggle \{ display: flex; \}/, 'phones and tablets: the menu button, as before');
});

// Found by the review of this change: the menu was drawn again from the browser's storage, so
// where the browser cannot store (storage full or blocked) an answer from the server changed nothing.
test('a browser that cannot store still follows the server\'s answer on this page', async () => {
  const page = openAdminPage({ ai: true, nabh: true }, { '__refuse__': '1' });
  await page.settle();
  assert.deepEqual(page.drawn[page.drawn.length - 1], FULL);
});

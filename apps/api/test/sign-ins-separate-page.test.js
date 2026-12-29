'use strict';

// Owner review 29 Dec 2026 (BUGS.md Q1, Q12): the super admin, a hospital admin and a supervisor
// signed in on one browser replaced each other. The super admin shared the admin's keys
// (token/user), every request read them again, and one sign-out or expired sign-in cleared all.
// Now: each sign-in has its own keys, "Enter" marks one tab (sessionStorage), a page keeps the
// account it was opened with and stops when another one takes its place.
// Runs public/js/app.js in a minimal fake browser (same harness as frontend-logout.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

const ADMIN_A = { id: 'admin-a', name: 'Kiran Rao', role: 'ADMIN', orgId: 'org-a', orgSlug: 'city' };
const ADMIN_B = { id: 'admin-b', name: 'Asha Nair', role: 'ADMIN', orgId: 'org-b', orgSlug: 'care' };
const OWNER = { id: 'sa', name: 'Owner', role: 'SUPER_ADMIN', orgId: null };
const SUP_A = { id: 'sup-a', name: 'Ravi', orgId: 'org-a', orgSlug: 'city' };
const SUP_B = { id: 'sup-b', name: 'Meena', orgId: 'org-a', orgSlug: 'city' };
const signedIn = (...pairs) => Object.fromEntries(pairs.map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));

// local/session: what the browser already holds. answer(url, headers) -> { status, body }.
function open(pathname, { local = {}, session = {}, answer = () => ({ status: 200, body: { ok: true } }) } = {}) {
  const store = local instanceof Map ? local : new Map(Object.entries(local));
  const tab = session instanceof Map ? session : new Map(Object.entries(session));
  const calls = [];
  const written = []; // every innerHTML a page element was given (the "page has stopped" box)
  // Absorbs any DOM access. An element made by createElement also gives back its text as HTML,
  // which is how App.esc() escapes a name.
  const fakeNode = (made) => {
    let text = '';
    return new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === Symbol.toPrimitive) return () => '';
        if (prop === 'then') return undefined;
        if (prop === 'length') return 0;
        if (prop === 'createElement') return () => fakeNode(true);
        if (made && prop === 'innerHTML') return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return fakeNode();
      },
      set(_t, prop, value) {
        if (prop === 'textContent') text = String(value);
        if (prop === 'innerHTML') written.push(String(value));
        return true;
      },
      apply() { return fakeNode(); }
    });
  };
  const storage = (map) => ({ getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) });
  const listeners = {};
  const location = { pathname, href: '', origin: 'http://localhost', search: '', hash: '', replace(u) { location.href = u; }, reload() { location.href = pathname; } };
  const sandbox = {
    console, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: storage(store), sessionStorage: storage(tab), location,
    navigator: { userAgent: 'node-test', onLine: true },
    document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fetch: async (url, opts = {}) => {
      const headers = opts.headers || {};
      calls.push({ url, method: (opts.method || 'GET').toUpperCase(), headers });
      const r = answer(url, headers) || { status: 200, body: { ok: true } };
      return new Response(JSON.stringify(r.body || {}), { status: r.status || 200, headers: { 'content-type': 'application/json', ...(r.headers || {}) } });
    }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  sandbox.App.toast = () => {};
  const sentTo = (url) => calls.filter((c) => c.url === '/api' + url);
  // What a browser does in every other tab when one tab changes the shared storage.
  const otherTabChanged = () => (listeners.storage || []).forEach((fn) => fn({}));
  // The browser shows a page again from its page cache (Back).
  const backFromPageCache = () => (listeners.pageshow || []).forEach((fn) => fn({ persisted: true }));
  return { App: sandbox.App, store, tab, calls, written, location, sentTo, otherTabChanged, backFromPageCache };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const bearer = (c) => String(c.headers.Authorization || '');

test('the super admin signs in next to a hospital admin: each page keeps its own sign-in', async () => {
  const local = new Map(Object.entries(signedIn(['token', 'admin-a-token'], ['user', ADMIN_A], ['sa_token', 'owner-token'], ['sa_user', OWNER])));
  const adminPage = open('/city/hk/admin-dashboard', { local });
  const ownerPage = open('/superadmin-dashboard', { local });
  await adminPage.App.apiFetch('/workers');
  await ownerPage.App.apiFetch('/superadmin/analytics');
  assert.equal(bearer(adminPage.sentTo('/workers')[0]), 'Bearer admin-a-token');
  assert.equal(bearer(ownerPage.sentTo('/superadmin/analytics')[0]), 'Bearer owner-token');
  assert.equal(adminPage.App.getUser().name, 'Kiran Rao');
  assert.equal(ownerPage.App.getUser().role, 'SUPER_ADMIN');
});

test('"Enter" marks one tab: that tab is the super admin inside the hospital, also with an admin signed in', async () => {
  const local = signedIn(['token', 'admin-b-token'], ['user', ADMIN_B], ['sa_token', 'owner-token'], ['sa_user', OWNER], ['orgName', 'Care Clinic']);
  const entered = open('/city/hk/admin-workers', { local, session: { saOrg: JSON.stringify({ id: 'org-a', name: 'City Hospital', logoUrl: '', slug: 'city' }) } });
  assert.equal(entered.App.initAdmin('admin-workers'), true);
  await entered.App.apiFetch('/workers', { method: 'POST', body: '{}' });
  const sent = entered.sentTo('/workers')[0];
  assert.equal(bearer(sent), 'Bearer owner-token');
  assert.equal(sent.headers['X-Org-Id'], 'org-a');
  // Another tab of the same browser, never "entered": the hospital admin's.
  const plain = open('/care/hk/admin-workers', { local });
  await plain.App.apiFetch('/workers');
  assert.equal(bearer(plain.sentTo('/workers')[0]), 'Bearer admin-b-token');
  assert.equal(plain.sentTo('/workers')[0].headers['X-Org-Id'], undefined);
});

test('a page opened as one admin stops when another admin signs in on this device: nothing is sent', async () => {
  const page = open('/city/hk/admin-attendance', { local: signedIn(['token', 'admin-a-token'], ['user', ADMIN_A]) });
  assert.equal(page.App.initAdmin('admin-attendance'), true);
  await settle();
  const before = page.calls.length;
  page.store.set('token', 'admin-b-token'); // another tab: Asha signs in
  page.store.set('user', JSON.stringify(ADMIN_B));
  page.otherTabChanged();
  assert.ok(page.written.some((h) => /This page has stopped/.test(h) && /Kiran Rao/.test(h) && /Asha Nair/.test(h)), 'says who it was opened as and who signed in');
  assert.ok(page.written.some((h) => h.includes('href="/care/hk/admin-dashboard"')), 'offers the new account\'s own hospital address');
  assert.equal(await page.App.apiFetch('/attendance/bulk', { method: 'POST', body: '{}' }), null);
  assert.equal(page.App.getToken(), null);
  assert.equal(page.calls.length, before, 'no request left the page');
  assert.equal(page.store.get('token'), 'admin-b-token', 'the new sign-in is untouched');
});

test('the same person signing in again keeps the page working', async () => {
  const page = open('/city/hk/admin-attendance', { local: signedIn(['token', 'admin-a-token'], ['user', ADMIN_A]) });
  page.store.set('token', 'admin-a-token-2');
  page.otherTabChanged();
  await page.App.apiFetch('/workers');
  assert.equal(bearer(page.sentTo('/workers')[0]), 'Bearer admin-a-token-2');
  assert.ok(!page.written.some((h) => /has stopped/.test(h)));
});

test('signed out in another tab: the page goes to its sign-in page and sends nothing', async () => {
  const page = open('/city/hk/admin-attendance', { local: signedIn(['token', 'admin-a-token'], ['user', ADMIN_A]) });
  page.store.delete('token'); page.store.delete('user');
  page.otherTabChanged();
  assert.match(page.location.href, /\/city\/hk\/admin-login$/);
  assert.equal(await page.App.apiFetch('/workers'), null);
  assert.equal(page.calls.length, 0);
});

test('a supervisor page stops when another supervisor signs in on the phone', async () => {
  const page = open('/city/hk/supervisor-attendance', { local: signedIn(['sup_token', 'sup-a-token'], ['sup_user', SUP_A]) });
  page.store.set('sup_token', 'sup-b-token');
  page.store.set('sup_user', JSON.stringify(SUP_B));
  assert.equal(await page.App.supFetch('/attendance/bulk', { method: 'POST', body: '{}' }), null);
  assert.equal(page.App.getSupToken(), null, 'the unsent-records sender reads this and waits');
  assert.equal(page.calls.length, 0);
  assert.ok(page.written.some((h) => /This page has stopped/.test(h) && /Meena/.test(h)));
});

test('a sign-in page never stops: it replaces the account on purpose', async () => {
  const page = open('/city/hk/supervisor-login', { local: signedIn(['sup_token', 'sup-a-token'], ['sup_user', SUP_A]) });
  page.store.set('sup_token', 'sup-b-token');
  page.store.set('sup_user', JSON.stringify(SUP_B));
  assert.equal(page.App.getSupToken(), 'sup-b-token');
  assert.ok(!page.written.some((h) => /has stopped/.test(h)));
});

test('an expired sign-in ends only itself', async () => {
  const all = () => signedIn(['token', 'admin-a-token'], ['user', ADMIN_A], ['sup_token', 'sup-a-token'], ['sup_user', SUP_A], ['sa_token', 'owner-token'], ['sa_user', OWNER]);
  const refused = () => ({ status: 401, body: { error: 'Unauthorized' } });
  const admin = open('/city/hk/admin-dashboard', { local: all(), answer: refused });
  assert.equal(await admin.App.apiFetch('/workers'), null);
  assert.deepEqual([admin.store.has('token'), admin.store.has('user'), admin.store.get('sup_token'), admin.store.get('sa_token')], [false, false, 'sup-a-token', 'owner-token']);
  assert.match(admin.location.href, /admin-login$/);
  const sup = open('/city/hk/supervisor-scan', { local: all(), answer: refused });
  assert.equal(await sup.App.supFetch('/locations'), null);
  assert.deepEqual([sup.store.has('sup_token'), sup.store.has('sup_user'), sup.store.get('token'), sup.store.get('sa_token')], [false, false, 'admin-a-token', 'owner-token']);
  const owner = open('/superadmin-dashboard', { local: all(), answer: refused });
  assert.equal(await owner.App.apiFetch('/superadmin/analytics'), null);
  assert.deepEqual([owner.store.has('sa_token'), owner.store.get('token'), owner.store.get('sup_token')], [false, 'admin-a-token', 'sup-a-token']);
  assert.equal(owner.location.href, '/superadmin-login');
});

test('signing out ends one sign-in: the others on this device stay', async () => {
  const all = () => signedIn(['token', 'admin-a-token'], ['user', ADMIN_A], ['sup_token', 'sup-a-token'], ['sup_user', SUP_A], ['sa_token', 'owner-token'], ['sa_user', OWNER], ['orgSlug', 'city'], ['orgName', 'City Hospital']);
  const admin = open('/city/hk/admin-dashboard', { local: all() });
  admin.App.logout();
  assert.deepEqual([admin.store.has('token'), admin.store.has('user'), admin.store.get('sup_token'), admin.store.get('sa_token'), admin.store.get('orgName')], [false, false, 'sup-a-token', 'owner-token', 'City Hospital']);
  assert.equal(bearer(admin.sentTo('/auth/logout')[0]), 'Bearer admin-a-token');
  const sup = open('/city/hk/supervisor-scan', { local: all() });
  await sup.App.logoutSup();
  assert.deepEqual([sup.store.has('sup_token'), sup.store.get('token'), sup.store.get('sa_token')], [false, 'admin-a-token', 'owner-token']);
  const owner = open('/superadmin-dashboard', { local: all() });
  owner.App.logoutSA();
  assert.deepEqual([owner.store.has('sa_token'), owner.store.has('sa_user'), owner.store.get('token'), owner.store.get('sup_token')], [false, false, 'admin-a-token', 'sup-a-token']);
  assert.equal(bearer(owner.sentTo('/auth/logout')[0]), 'Bearer owner-token');
});

test('the super admin inside a hospital signs out as the super admin', async () => {
  const local = signedIn(['token', 'admin-a-token'], ['user', ADMIN_A], ['sa_token', 'owner-token'], ['sa_user', OWNER]);
  const entered = open('/city/hk/admin-workers', { local, session: { saOrg: JSON.stringify({ id: 'org-a', name: 'City', logoUrl: '', slug: 'city' }) } });
  entered.App.logout();
  assert.equal(bearer(entered.sentTo('/auth/logout')[0]), 'Bearer owner-token');
  assert.deepEqual([entered.store.has('sa_token'), entered.store.get('token'), entered.tab.has('saOrg')], [false, 'admin-a-token', false]);
  assert.equal(entered.location.href, '/superadmin-login');
});

test('a super admin signed in before this version is moved to its own keys, still inside its hospital', async () => {
  const local = signedIn(['token', 'owner-token'], ['user', OWNER], ['selectedOrgId', 'org-a'], ['selectedOrgName', 'City'], ['orgSlug', 'city'], ['orgName', 'City']);
  const page = open('/city/hk/admin-workers', { local });
  assert.equal(page.App.initAdmin('admin-workers'), true);
  await page.App.apiFetch('/workers');
  assert.deepEqual([page.store.get('sa_token'), page.store.has('token'), page.store.has('user'), page.store.has('selectedOrgId')], ['owner-token', false, false, false]);
  assert.equal(JSON.parse(page.tab.get('saOrg')).id, 'org-a');
  assert.equal(bearer(page.sentTo('/workers')[0]), 'Bearer owner-token');
  assert.equal(page.sentTo('/workers')[0].headers['X-Org-Id'], 'org-a');
});

test('the super admin on a hospital address it has not entered goes to its dashboard; with nobody signed in, the sign-in page', () => {
  const owner = open('/city/hk/admin-workers', { local: signedIn(['sa_token', 'owner-token'], ['sa_user', OWNER]) });
  assert.equal(owner.App.initAdmin('admin-workers'), false);
  assert.equal(owner.location.href, '/superadmin-dashboard');
  const nobody = open('/city/hk/admin-workers');
  assert.equal(nobody.App.initAdmin('admin-workers'), false);
  assert.match(nobody.location.href, /\/city\/hk\/admin-login$/);
});

test('the super admin pages are outside every hospital: opening one ends the tab\'s "Enter"', async () => {
  const page = open('/superadmin-dashboard', { local: signedIn(['sa_token', 'owner-token'], ['sa_user', OWNER]), session: { saOrg: JSON.stringify({ id: 'org-a', name: 'City', logoUrl: '', slug: 'city' }) } });
  await page.App.apiFetch('/superadmin/analytics');
  assert.equal(page.tab.has('saOrg'), false);
  assert.equal(page.sentTo('/superadmin/analytics')[0].headers['X-Org-Id'], undefined);
});

// Q12: with an admin and a supervisor signed in on one device, a page asked with the other's sign-in.
test('one device, admin and supervisor: each page asks and shows photos with its own sign-in', async () => {
  const local = () => signedIn(['token', 'admin-a-token-0123456789'], ['user', ADMIN_A], ['sup_token', 'sup-a-token-0123456789'], ['sup_user', SUP_A]);
  const me = () => ({ status: 200, body: { org: { attendanceMode: 'advanced', enabledModules: ['hk'] } } });
  const admin = open('/city/hk/admin-attendance', { local: local(), answer: me });
  await admin.App.getAttendanceMode();
  await admin.App.getOrgModules();
  assert.ok(admin.sentTo('/auth/me').length >= 1);
  for (const c of admin.sentTo('/auth/me')) assert.equal(bearer(c), 'Bearer admin-a-token-0123456789');
  assert.match(admin.App.imgUrl('/images/uploads/org-a/a.webp'), /token=admin-a-token-0123456789$/);
  const sup = open('/city/hk/supervisor-clean', { local: local(), answer: me });
  await sup.App.getAttendanceMode();
  for (const c of sup.sentTo('/auth/me')) assert.equal(bearer(c), 'Bearer sup-a-token-0123456789');
  assert.match(sup.App.imgUrl('/images/uploads/org-a/a.webp'), /token=sup-a-token-0123456789$/);
});

// P8: an admin of one hospital on another hospital's address saw their own data under that name.
test('an admin on another hospital\'s address is taken to their own hospital\'s address', async () => {
  const me = (url) => (url === '/api/auth/me' ? { status: 200, body: { id: 'admin-b', role: 'ADMIN', org: { id: 'org-b', slug: 'care', name: 'Care Clinic' } } } : null);
  const page = open('/city/hk/admin-locations', { local: signedIn(['token', 'admin-b-token'], ['user', ADMIN_B]), answer: me });
  page.location.search = '?x=1';
  assert.equal(page.App.initAdmin('admin-locations'), true);
  await settle();
  assert.equal(page.location.href, '/care/hk/admin-locations?x=1');
  const own = open('/care/hk/admin-locations', { local: signedIn(['token', 'admin-b-token'], ['user', ADMIN_B]), answer: me });
  own.App.initAdmin('admin-locations');
  await settle();
  assert.equal(own.location.href, '');
});

// Found by the review of this change: a page sent to the sign-in page (its account signed out)
// and later shown again by "Back" stood there dead, sending nothing and saying nothing.
test('a page that comes back from the page cache after its account signed out says why it has stopped', async () => {
  const page = open('/city/hk/admin-attendance', { local: signedIn(['token', 'admin-a-token'], ['user', ADMIN_A]) });
  page.store.delete('token'); page.store.delete('user');
  page.otherTabChanged(); // signed out elsewhere: sent to the sign-in page
  assert.match(page.location.href, /admin-login$/);
  page.store.set('token', 'admin-b-token'); // someone else signs in there, then presses Back
  page.store.set('user', JSON.stringify(ADMIN_B));
  page.backFromPageCache();
  assert.ok(page.written.some((h) => /This page has stopped/.test(h) && /Asha Nair/.test(h)));
  assert.equal(await page.App.apiFetch('/workers'), null);
  assert.equal(page.calls.length, 0);
});

// Also from the review: a supervisor page never acts as the super admin, so a tab's "Enter" mark
// does not give it the entered hospital's name and logo.
test('a supervisor page ignores the tab\'s "Enter" mark', async () => {
  const local = signedIn(['sup_token', 'sup-a-token'], ['sup_user', SUP_A], ['sa_token', 'owner-token'], ['sa_user', OWNER], ['orgSlug', 'city'], ['orgName', 'City Hospital']);
  const page = open('/supervisor-scan', { local, session: { saOrg: JSON.stringify({ id: 'org-b', name: 'Care Clinic', logoUrl: '', slug: 'care' }) } });
  assert.equal(page.App.getOrgSlug(), 'city', 'the supervisor\'s own hospital address');
  await page.App.supFetch('/locations');
  assert.equal(page.sentTo('/locations')[0].headers['X-Org-Id'], undefined);
});

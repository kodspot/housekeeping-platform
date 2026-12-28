'use strict';

// Master audit M9 / IMPROVEMENTS F9: with no network a supervisor could not record the next room.
// The pages were never kept on the phone and the cleaning screen fetched its data every time; the
// outbox only protected a screen already open. The module worker now keeps the scan and cleaning
// screens and their look-ups (network first, about 4 s; look-ups at most 48 hours old), and
// nothing else under /api. Runs the worker the server sends with fake caches and a fake network.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const { prisma } = require('../src/lib/prisma');
prisma.organization.findUnique = async ({ where }) => (where.slug === 'city' ? { id: 'org-city', status: 'ACTIVE', enabledModules: ['hk'] } : null);

const ORIGIN = 'http://localhost';
const HOUR = 60 * 60 * 1000;
let CODE;

async function workerCode() {
  if (CODE) return CODE;
  const app = require('fastify')({ logger: false });
  await require('../src/plugins/content').registerContentPlugins(app);
  app.register(require('../src/routes/pages'));
  await app.ready();
  CODE = (await app.inject({ url: '/city/hk/sw.js' })).body;
  await app.close();
  return CODE;
}

// One phone: the worker with its caches, a network that is 'up', 'down' or 'hung', and a clock.
async function phone() {
  const stores = new Map();
  const key = (k) => (typeof k === 'string' ? new URL(k, ORIGIN).href : k.url);
  const open = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const s = stores.get(name);
    return {
      match: async (k) => (s.has(key(k)) ? s.get(key(k)).clone() : undefined), put: async (k, r) => { s.set(key(k), r); },
      addAll: async (list) => { for (const u of list) s.set(key(u), await p.fetch({ url: key(u) })); }
    };
  };
  const caches = {
    open: async (name) => open(name),
    match: async (k) => { for (const s of stores.values()) if (s.has(key(k))) return s.get(key(k)).clone(); return undefined; },
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name)
  };
  const p = { network: 'up', now: Date.parse('2026-09-17T05:00:00Z'), served: 0, handlers: {}, caches, stores };
  // What the server answers: JSON for /api, a page otherwise.
  p.fetch = (req) => {
    if (p.network === 'down') return Promise.reject(new TypeError('Failed to fetch'));
    if (p.network === 'hung') return new Promise(() => {});
    const n = ++p.served;
    const u = new URL(req.url);
    return Promise.resolve(u.pathname.startsWith('/api/')
      ? new Response(JSON.stringify({ answer: n, path: u.pathname + u.search }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } })
      : new Response(`<html>page ${n} ${u.pathname}</html>`, { status: 200, headers: { 'content-type': 'text/html' } }));
  };
  const self = { addEventListener: (type, fn) => { p.handlers[type] = fn; }, skipWaiting() {}, clients: { claim() {} }, location: { origin: ORIGIN, href: ORIGIN + '/city/hk/sw.js' } };
  // Runs a worker version on this phone (same caches); a new version replaces the old one's handlers.
  p.load = (code) => vm.runInNewContext(code, {
    self, caches, fetch: (r) => p.fetch(r), Response, Headers, URL, Promise, console, crypto, TextEncoder,
    setTimeout: (fn) => setTimeout(fn, 0), // the time limit passes at once
    Date: { now: () => p.now }, Number, String, JSON
  });
  p.load(await workerCode());
  p.lifecycle = async (type) => { const waits = []; p.handlers[type]({ waitUntil: (w) => waits.push(w) }); await Promise.all(waits); };
  await caches.open('test-offline').then((c) => c.put('/offline.html', new Response('<html>You\'re Offline</html>')));
  // A request from the phone: resolves to the worker's answer, or undefined when the worker
  // leaves it to the browser.
  p.get = async (path, { from = '/city/hk/supervisor-clean?locationId=r1', mode = 'cors', method = 'GET', auth = 'Bearer A' } = {}) => {
    const request = { url: ORIGIN + path, method, mode, referrer: from ? ORIGIN + from : '', headers: new Headers({ Authorization: auth }) };
    let answer;
    const waits = [];
    p.handlers.fetch({ request, respondWith: (r) => { answer = Promise.resolve(r); }, waitUntil: (w) => waits.push(w) });
    if (!answer) return undefined;
    const res = await answer;
    await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 100))]); // a hung network keeps its wait open
    return res;
  };
  p.text = async (path, opts) => { const r = await p.get(path, opts); return r ? (r.type === 'error' ? 'network error' : await r.text()) : undefined; };
  return p;
}

const WORKERS = '/api/workers?limit=500&active=true';
const T = { timeout: 10_000 };

// Build the worker once, outside the tests' 10 s limit: starting the app took 13.5 s on a busy PC.
before(async () => { await workerCode(); });

test('the cleaning screen\'s look-ups are kept, and used when there is no network', T, async () => {
  const p = await phone();
  const online = JSON.parse(await p.text(WORKERS));
  p.network = 'down';
  assert.deepEqual(JSON.parse(await p.text(WORKERS)), online, 'no network: the kept answer');
  assert.equal(await p.text('/api/shift-config'), 'network error', 'never fetched: no answer');
});

test('every look-up the scan and cleaning screens need is kept; the scan screen\'s _t is ignored', T, async () => {
  const p = await phone();
  const paths = ['/api/locations/qr/WARD101?_t=111', '/api/shift-config', '/api/locations/r1/schedule', WORKERS,
    '/api/attendance/present-workers?date=2026-09-17&locationId=f1', '/api/duty-roster/floor-workers?locationId=f1&date=2026-09-17&shift=GENERAL',
    '/api/room-vacancies/room?locationId=r1', '/api/auth/me'];
  for (const path of paths) await p.get(path);
  p.network = 'down';
  for (const path of paths) {
    const asked = path.replace('_t=111', '_t=222');
    assert.notEqual(await p.text(asked), 'network error', asked);
  }
  assert.equal(JSON.parse(await p.text('/api/locations/qr/WARD101?_t=333', { from: '/city/hk/supervisor-scan' })).path, '/api/locations/qr/WARD101?_t=111');
});

test('nothing else under /api is kept: other screens, other look-ups, photos, sending', T, async () => {
  const p = await phone();
  assert.equal(await p.get(WORKERS, { from: '/city/hk/admin-workers' }), undefined, 'an admin page');
  assert.equal(await p.get(WORKERS, { from: '/city/hk/supervisor-attendance' }), undefined, 'another supervisor page');
  assert.equal(await p.get('/api/floor-check-ins/needed?locationId=r1'), undefined, 'the floor check-in question: offline the form stays');
  assert.equal(await p.get('/api/notifications?limit=20'), undefined);
  assert.equal(await p.get('/api/images/uploads/org-city/a.jpg'), undefined, 'photos');
  assert.equal(await p.get('/api/cleaning-records', { method: 'POST' }), undefined, 'sending a record');
  assert.equal(await p.get(WORKERS, { from: '' }), undefined, 'unknown page');
  assert.deepEqual([...(p.stores.get('kodspot-answers') || new Map()).keys()], []);
});

test('a kept look-up is used for 48 hours, not longer', T, async () => {
  const p = await phone();
  const kept = JSON.parse(await p.text(WORKERS));
  p.network = 'down';
  p.now += 47 * HOUR;
  assert.deepEqual(JSON.parse(await p.text(WORKERS)), kept, '47 hours');
  p.now += 2 * HOUR;
  assert.equal(await p.text(WORKERS), 'network error', '49 hours');
});

test('a page the network does not answer: after the time limit the kept copy', T, async () => {
  const p = await phone();
  const nav = { mode: 'navigate', from: '' };
  const kept = await p.text('/city/hk/supervisor-scan', nav);
  p.network = 'hung';
  assert.equal(await p.text('/city/hk/supervisor-scan', nav), kept);
});

// Review of M9: a kept look-up replaced a slow server answer after 4 s, bypassing the room
// look-up's no-store (8fa3c12) and hiding a late 401/410. Look-ups now use a kept answer only
// when the network fails.
test('a slow but working network: the look-up waits for the server, even when an answer is kept', T, async () => {
  const p = await phone();
  await p.text(WORKERS);
  let late;
  p.fetch = () => new Promise((resolve) => { late = () => resolve(new Response('{"late":true}', { headers: { 'content-type': 'application/json' } })); });
  const answer = p.text(WORKERS);
  await new Promise((r) => setTimeout(r, 20));
  late();
  assert.equal(await answer, '{"late":true}');
});

test('a refusal from the server (401, 404, 410) reaches the page, not the kept answer', T, async () => {
  const p = await phone();
  const kept = JSON.parse(await p.text('/api/locations/qr/WARD101', { from: '/city/hk/supervisor-scan' }));
  for (const status of [401, 404, 410]) {
    p.fetch = () => Promise.resolve(new Response(JSON.stringify({ error: 'no' }), { status, headers: { 'content-type': 'application/json' } }));
    const r = await p.get('/api/locations/qr/WARD101', { from: '/city/hk/supervisor-scan' });
    assert.equal(r.status, status);
  }
  p.network = 'down';
  p.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
  assert.deepEqual(JSON.parse(await p.text('/api/locations/qr/WARD101', { from: '/city/hk/supervisor-scan' })), kept, 'a refusal is never kept');
});

// Review of M9: on a shared phone an answer still on its way when a supervisor signed out was
// kept after app.js had emptied the cache, and the next person could be served it.
test('a kept look-up is given only to the same sign-in, also one stored after sign-out', T, async () => {
  const p = await phone();
  let late;
  p.fetch = () => new Promise((resolve) => { late = () => resolve(new Response('{"for":"A"}', { headers: { 'content-type': 'application/json' } })); });
  const inFlight = p.text('/api/shift-config', { auth: 'Bearer A' });
  p.stores.delete('kodspot-answers'); // A signs out: app.js empties the kept answers
  await new Promise((r) => setTimeout(r, 20));
  late();
  await inFlight;
  p.network = 'down';
  p.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
  assert.equal(await p.text('/api/shift-config', { auth: 'Bearer B' }), 'network error', 'B: A\'s answer stored after sign-out');
  assert.equal(await p.text('/api/shift-config', { auth: '' }), 'network error', 'nobody signed in');
  assert.equal(await p.text('/api/shift-config', { auth: 'Bearer A' }), '{"for":"A"}', 'A itself');
  const stored = [...p.stores.get('kodspot-answers').values()].map((r) => r.headers.get('X-Kept-For'));
  assert.ok(stored.every((h) => /^[0-9a-f]{64}$/.test(h)), 'only a hash of the sign-in is stored, never the token');
});

// Review of M9: the kept screens lived in the versioned cache, so the first worker update deleted
// them and, until they were opened again online, they showed "You're Offline".
test('after a worker update the scan and cleaning screens and every script they load still open with no network', T, async () => {
  const p = await phone();
  const code = await workerCode();
  await p.lifecycle('install');
  await p.lifecycle('activate');
  await p.text('/city/hk/supervisor-clean?locationId=r1', { mode: 'navigate', from: '' });
  p.load(code.replace(/kodspot-hk-\w+'/, 'kodspot-hk-NEWTAG0000\''));
  await p.lifecycle('install');
  await p.lifecycle('activate');
  assert.ok(![...p.stores.keys()].some((k) => k.startsWith('kodspot-hk-') && k !== 'kodspot-hk-NEWTAG0000'), 'old cache deleted');
  p.network = 'down';
  assert.match(await p.text('/city/hk/supervisor-clean?locationId=r2', { mode: 'navigate', from: '' }), /supervisor-clean/);
  assert.match(await p.text('/city/hk/supervisor-scan', { mode: 'navigate', from: '' }), /supervisor-scan/);
  const files = JSON.parse(code.match(/cache\.addAll\((\[[^\]]*\])\)/)[1]).filter((f) => f.startsWith('/js/') || f.startsWith('/css/'));
  assert.ok(files.includes('/js/jsQR.min.js') && files.includes('/js/custom-select.js'), 'scripts without a ?v= are pre-loaded');
  for (const f of files) assert.match(await p.text(f, { from: '/city/hk/supervisor-clean' }), new RegExp(f.split('?')[0].replace(/\./g, '\\.')), f);
});

test('the installed app\'s icon (module home) with no network opens the kept Scan screen', T, async () => {
  const p = await phone();
  await p.lifecycle('install');
  assert.match(await p.text('/city/hk/', { mode: 'navigate', from: '' }), /page \d+ \/city\/hk\/</, 'online: module home');
  p.network = 'down';
  for (const home of ['/city/hk/', '/city/hk']) {
    const r = await p.get(home, { mode: 'navigate', from: '' });
    assert.equal(r.status, 302, home);
    assert.equal(r.headers.get('location'), ORIGIN + '/city/hk/supervisor-scan');
  }
  assert.match(await p.text('/city/hk/supervisor-my-day', { mode: 'navigate', from: '' }), /You're Offline/, 'other pages: the offline page');
});

test('the scan and cleaning pages are kept by their address; any room opens; other pages: offline page', T, async () => {
  const p = await phone();
  const nav = { mode: 'navigate', from: '/city/hk/supervisor-scan' };
  assert.equal(await p.text('/city/hk/supervisor-scan', nav), '<html>page 1 /city/hk/supervisor-scan</html>');
  assert.equal(await p.text('/city/hk/supervisor-clean?locationId=r1&name=Ward%20101', nav), '<html>page 2 /city/hk/supervisor-clean</html>');
  await p.text('/city/hk/supervisor-my-day', nav);
  p.network = 'down';
  assert.equal(await p.text('/city/hk/supervisor-clean?locationId=r2&name=Ward%20102', nav), '<html>page 2 /city/hk/supervisor-clean</html>', 'another room: the kept page');
  assert.equal(await p.text('/city/hk/supervisor-scan', nav), '<html>page 1 /city/hk/supervisor-scan</html>');
  assert.match(await p.text('/city/hk/supervisor-my-day', nav), /You're Offline/, 'a page that is not kept');
});

test('a page never opened online shows the offline page', T, async () => {
  const p = await phone();
  p.network = 'down';
  assert.match(await p.text('/city/hk/supervisor-clean?locationId=r1', { mode: 'navigate' }), /You're Offline/);
});

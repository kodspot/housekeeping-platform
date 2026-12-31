'use strict';

// The bell (public/js/app.js initNotifications) on admin and supervisor pages.
// Bug T8: tapping a nursing report or a guest-rejection notification did nothing; only
// complaint, assigned and resolved notifications opened their ticket.
// Bug T9: the bell chimed and showed a "new" toast on every page load while anything was
// unread, so a supervisor moving between screens heard it again and again.
// Runs public/js/app.js in a small fake browser (same idea as frontend-logout.test.js):
// elements by id, the bell's notification rows read back from the HTML the bell writes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

function element() {
  let html = '';
  let rows = null;
  const classes = new Set();
  const el = {
    style: {}, dataset: {}, listeners: {}, textContent: '', firstChild: null,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c) => (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) },
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); rows = null; },
    insertAdjacentHTML(_where, more) { el.innerHTML = html + more; },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    removeEventListener() {}, appendChild() {}, insertBefore() {}, remove() {}, setAttribute() {},
    closest: () => null, querySelector: () => element(),
    // Only the bell's rows: <div class="notif-item ..." data-id data-entity data-type>.
    querySelectorAll(selector) {
      if (selector !== '.notif-item') return [];
      rows = rows || [...html.matchAll(/<div class="notif-item([^"]*)" data-id="([^"]*)" data-entity="([^"]*)" data-type="([^"]*)"/g)].map((m) => {
        const row = element();
        m[1].trim().split(/\s+/).filter(Boolean).forEach((c) => row.classList.add(c));
        row.dataset = { id: m[2], entity: m[3], type: m[4] };
        return row;
      });
      return rows;
    }
  };
  return el;
}

// answers(url) -> JSON body the server sends for that bell request.
// store: this browser's localStorage, shared between page loads.
function loadApp({ page = 'admin-dashboard', answers, store = new Map() }) {
  const byId = new Map();
  const intervals = [];
  const location = { pathname: `/demo/hk/${page}`, href: '', origin: 'http://localhost', search: '', hash: '' };
  const document = {
    getElementById: (id) => { if (!byId.has(id)) byId.set(id, element()); return byId.get(id); },
    querySelector: () => element(), querySelectorAll: () => [], createElement: () => element(),
    addEventListener() {}, body: element(), documentElement: element(), head: element()
  };
  let chimes = 0;
  const sandbox = {
    console, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, setInterval: (fn) => intervals.push(fn), clearInterval() {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location, document, navigator: { userAgent: 'node-test', onLine: true },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    // Two tones per chime: count chimes from the first oscillator of each.
    AudioContext: function () {
      const node = () => ({ connect() {}, start() {}, stop() {}, frequency: {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } });
      let osc = 0;
      return { state: 'running', currentTime: 0, destination: {}, resume: async () => {}, createGain: node, createOscillator: () => { if (osc++ % 2 === 0) chimes++; return node(); } };
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  const requests = [];
  const fetcher = async (url, opts = {}) => {
    requests.push({ url, method: opts.method || 'GET' });
    const body = answers(url);
    return { ok: body != null, status: body != null ? 200 : 503, json: async () => body };
  };
  return { App: sandbox.App, $: document.getElementById, location, store, requests, fetcher, chimes: () => chimes, poll: () => intervals[0]() };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const notif = (over) => ({ id: 'n1', type: 'public_complaint', entityId: 'ticket-9', title: 'Something', body: null, isRead: false, createdAt: new Date().toISOString(), ...over });

// Opens the bell and taps the first notification; returns where the page went.
async function tapFirst({ page, context, n }) {
  const b = loadApp({ page, answers: (url) => (url.startsWith('/notifications?') ? { notifications: [n], total: 1, unread: 1 } : { count: 1 }) });
  b.App.initNotifications(b.fetcher, context);
  await settle();
  b.$('notifBell').listeners.click[0]({ stopPropagation() {} });
  await settle();
  const rows = b.$('notifList').querySelectorAll('.notif-item');
  assert.equal(rows.length, 1, 'the bell lists the notification');
  rows[0].listeners.click[0]({ target: { closest: () => null } });
  await settle();
  return b;
}

for (const type of ['nursing_complaint', 'ticket_review_rejected', 'public_complaint']) {
  test(`T8: tapping a ${type} notification opens its ticket (admin)`, async () => {
    const b = await tapFirst({ page: 'admin-dashboard', n: notif({ type }) });
    assert.equal(b.location.href, '/demo/hk/admin-tickets?ticket=ticket-9');
    assert.ok(b.requests.some((r) => r.url === '/notifications/n1/read' && r.method === 'PATCH'), 'marked read');
  });

  test(`T8: tapping a ${type} notification opens its ticket (supervisor)`, async () => {
    const b = await tapFirst({ page: 'supervisor-my-day', context: 'supervisor', n: notif({ type }) });
    assert.equal(b.location.href, '/demo/hk/supervisor-tickets?ticket=ticket-9');
  });
}

// T9. The server's answers while `unread` notifications wait, the newest made at `newest`.
const waiting = (unread, newest) => (url) => (url.startsWith('/notifications?')
  ? { notifications: [notif({ id: 'n-' + newest, createdAt: newest })], total: unread, unread }
  : { count: unread });

async function openPage(store, answers, page = 'admin-dashboard', context) {
  const b = loadApp({ page, answers, store });
  b.App.initNotifications(b.fetcher, context);
  await settle();
  return b;
}

test('T9: the bell chimes once for unread notifications, not again on the next page', async () => {
  const store = new Map([['user', JSON.stringify({ id: 'admin-1', role: 'ADMIN' })]]);
  const first = await openPage(store, waiting(2, '2026-12-28T04:00:00.000Z'));
  assert.equal(first.chimes(), 1, 'first time this browser sees them');
  const next = await openPage(store, waiting(2, '2026-12-28T04:00:00.000Z'), 'admin-tickets');
  assert.equal(next.chimes(), 0, 'the same unread notifications on the next page');
});

test('T9: a notification that came while moving between pages still chimes', async () => {
  const store = new Map([['sup_user', JSON.stringify({ id: 'sup-1' })]]);
  await openPage(store, waiting(1, '2026-12-28T04:00:00.000Z'), 'supervisor-my-day', 'supervisor');
  const next = await openPage(store, waiting(2, '2026-12-28T04:05:00.000Z'), 'supervisor-tickets', 'supervisor');
  assert.equal(next.chimes(), 1);
});

test('T9: on an open page a new notification chimes, as before', async () => {
  const store = new Map([['user', JSON.stringify({ id: 'admin-1', role: 'ADMIN' })]]);
  let answers = waiting(1, '2026-12-28T04:00:00.000Z');
  const b = loadApp({ answers: (url) => answers(url), store });
  b.App.initNotifications(b.fetcher);
  await settle();
  assert.equal(b.chimes(), 1);
  await b.poll(); await settle();
  assert.equal(b.chimes(), 1, 'nothing new on the next poll');
  answers = waiting(2, '2026-12-28T04:10:00.000Z');
  await b.poll(); await settle();
  assert.equal(b.chimes(), 2, 'a new one');
});

test('T9: another user on the same browser hears their own unread notifications', async () => {
  const store = new Map([['user', JSON.stringify({ id: 'admin-1', role: 'ADMIN' })]]);
  await openPage(store, waiting(1, '2026-12-28T04:00:00.000Z'));
  store.set('user', JSON.stringify({ id: 'admin-2', role: 'ADMIN' }));
  const other = await openPage(store, waiting(1, '2026-12-28T03:00:00.000Z'));
  assert.equal(other.chimes(), 1);
});

test('T9: the check for what is new fails (network dropped, Wi-Fi sign-in page): the bell still chimes', async () => {
  const store = new Map([['user', JSON.stringify({ id: 'admin-1', role: 'ADMIN' })]]);
  const b = await openPage(store, (url) => {
    if (url.startsWith('/notifications?limit=1')) throw new Error('network dropped');
    return { count: 1 };
  });
  assert.equal(b.chimes(), 1, 'cannot tell what is new: ring, as before');
});

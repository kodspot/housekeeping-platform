'use strict';

// Owner review 29 Dec 2026, issues 5 and 10 (BUGS.md Q6, Q7, Q13): a record showed its time
// without the date ("15:07", "04:16"), in the device's own time zone. Records are shown with date
// and time, in India time, whatever the device is set to.
// Runs public/js/app.js in a minimal fake browser, on a device set to New York time.

process.env.TZ = 'America/New_York';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

function loadApp() {
  const fakeNode = () => new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;
      if (prop === 'length') return 0;
      return fakeNode();
    },
    set() { return true; },
    apply() { return fakeNode(); }
  });
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname: '/city/hk/admin-dashboard', href: '', origin: 'http://localhost', search: '', hash: '' },
    navigator: { userAgent: 'node-test', onLine: true },
    document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  return sandbox.App;
}

const App = loadApp();
const plain = (s) => String(s).replace(/[\u202f\u00a0]/g, ' ').toLowerCase(); // browsers differ in the space before am/pm
const thisYear = new Date(Date.now() + 5.5 * 3600000).getUTCFullYear();

test('the device really is elsewhere: its own clock reads New York time', () => {
  assert.equal(new Date('2026-12-28T22:46:00Z').getHours(), 17);
});

test('a record\'s moment is shown as date and time in India time', () => {
  // 22:46 UTC on the 28th is 04:16 on the 29th in India (the owner's night record).
  assert.equal(plain(App.fmtWhen(`${thisYear}-06-28T22:46:00Z`)), '29 jun, 4:16 am');
  assert.equal(plain(App.fmtWhen(`${thisYear}-06-29T09:37:00Z`)), '29 jun, 3:07 pm');
});

test('a record of another year also shows the year', () => {
  assert.equal(plain(App.fmtWhen('2020-03-01T18:45:00Z')), '2 mar 2020, 12:15 am');
});

test('no moment: a dash, as the other date helpers', () => {
  assert.equal(App.fmtWhen(null), '—');
  assert.equal(App.fmtWhen(''), '—');
});

test('the long date helpers are India time too', () => {
  assert.match(plain(App.fmtDate('2026-12-28T22:46:00Z')), /^29 dec 2026, 4:16 am$/);
  assert.match(App.fmtDateShort('2026-12-28T22:46:00Z'), /29/);
  // A date-only column (midnight UTC of the India date) keeps its day.
  assert.match(App.fmtDateShort('2026-12-29T00:00:00.000Z'), /29/);
});

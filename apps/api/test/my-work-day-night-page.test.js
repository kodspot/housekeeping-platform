'use strict';

// Owner review 29 Dec 2026, issue 10 (BUGS.md Q7): supervisor "My Work".
// - Every record shows its date and time (it showed the time only).
// - Records sit under the working day or night they belong to: a night round's records, also the
//   ones after midnight, under "Night of <the evening it began>" (the server says which night).
// - Found on the way: in the 7 and 30 day views every day heading was one day early ("Yesterday"
//   stood over the day before yesterday), because an India midnight was read with UTC getters.
// Runs the page's own script (page-sandbox.js) with app.js's real date helper.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { openPage } = require('./page-sandbox');

// App.fmtWhen as app.js defines it.
function realFmtWhen() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const fakeNode = () => new Proxy(function () {}, {
    get(_t, prop) { return prop === Symbol.toPrimitive ? () => '' : prop === 'then' ? undefined : prop === 'length' ? 0 : fakeNode(); },
    set() { return true; }, apply() { return fakeNode(); }
  });
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname: '/city/hk/supervisor-my-day', href: '', search: '', hash: '' }, navigator: { userAgent: 'node-test', onLine: true },
    document: fakeNode(), matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, fetch: async () => new Response('{}')
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'app.js' });
  return sandbox.App.fmtWhen;
}

const DAY = 86400000;
const indiaKey = (ms) => new Date(ms + 5.5 * 3600000).toISOString().slice(0, 10);
const TODAY = indiaKey(Date.now());
const dayKey = (back) => indiaKey(Date.parse(TODAY + 'T12:00:00+05:30') - back * DAY);
const at = (key, hhmm) => new Date(`${key}T${hhmm}:00+05:30`).toISOString();
const dayMonth = (key) => { const d = new Date(key + 'T00:00:00Z'); return d.getUTCDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]; };
const plain = (s) => s.replace(/<[^>]+>/g, ' ').replace(/[\u202f\u00a0]/g, ' ').replace(/\s+/g, ' ');

function openMyWork() {
  const sandbox = openPage('supervisor-my-day.html', { answer: () => ({ body: { cleaning: { records: [] }, tickets: { records: [] } } }) });
  sandbox.page.App.fmtWhen = realFmtWhen();
  sandbox.page.App.imgUrl = (u) => u;
  return sandbox;
}
const record = (cleanedAt, shift, extra) => ({ id: cleanedAt, cleanedAt, shift, status: 'SUBMITTED', location: { name: 'Casualty' }, images: [], workers: [], ...extra });

test('today\'s list: last night\'s records stand under "Night of <yesterday>", this afternoon\'s under "Today"', async () => {
  const { page, $, settle } = openMyWork();
  await settle();
  const yesterday = dayKey(1);
  page.renderClean([
    record(at(TODAY, '15:07'), 'AFTERNOON', { nightRound: false, roundDate: TODAY }),
    record(at(TODAY, '04:16'), 'EVENING', { nightRound: true, roundDate: yesterday }),
    record(at(TODAY, '03:09'), 'EVENING', { nightRound: true, roundDate: yesterday })
  ]);
  const text = plain($('cleanList').innerHTML);
  assert.match(text, new RegExp(`Today 1 record .*Night of ${dayMonth(yesterday)} 2 records`));
  // Every record keeps its real date and time.
  const d = dayMonth(TODAY);
  for (const when of [`${d}, 3:07 pm`, `${d}, 4:16 am`, `${d}, 3:09 am`]) assert.ok(text.toLowerCase().includes(when.toLowerCase()), `${when} in: ${text}`);
});

test('a night round before midnight is "Night of <today>"; a record with no night mark stays under its day', async () => {
  const { page, $, settle } = openMyWork();
  await settle();
  page.renderClean([
    record(at(TODAY, '23:10'), 'EVENING', { nightRound: true, roundDate: TODAY }),
    record(at(TODAY, '09:00'), 'MORNING', {}) // an answer kept by the phone from before this version
  ]);
  const text = plain($('cleanList').innerHTML);
  assert.match(text, new RegExp(`Night of ${dayMonth(TODAY)} 1 record .*Today 1 record`));
});

test('day headings name the right day (they were one day early)', async () => {
  const { page, settle } = openMyWork();
  await settle();
  assert.equal(page.prettyDateLabel(TODAY), 'Today');
  assert.equal(page.prettyDateLabel(dayKey(1)), 'Yesterday');
  const twoBack = dayKey(2);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(twoBack + 'T00:00:00Z').getUTCDay()];
  assert.equal(page.prettyDateLabel(twoBack), `${weekday}, ${dayMonth(twoBack)}`);
});

test('a ticket shows its date and time too', async () => {
  const { page, $, settle } = openMyWork();
  await settle();
  page.renderTickets([{ id: 't1', title: 'Tap leaking', status: 'RESOLVED', priority: 'NORMAL', resolvedAt: at(dayKey(1), '18:20'), location: { name: 'Ward 2' } }]);
  // On 1 January yesterday is in another year, and the app then writes the year too.
  assert.match(plain($('ticketList').innerHTML), new RegExp(`${dayMonth(dayKey(1))}( \\d{4})?, 6:20 pm`, 'i'));
});

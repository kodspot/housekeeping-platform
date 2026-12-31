'use strict';

// The admin's "Weekly offs" page (owner 2026-12-30): the hospital's rule and the people who
// differ, in plain words; a change is checked first ("what it means for the staff") and saved
// with the password pass. Runs admin-weekly-offs.html's own script in the page sandbox.

const test = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const FRIDAY = { mode: 'FIXED', days: [5] };
const DATA = {
  thisMonth: '2026-12', nextMonth: '2027-01',
  hospital: { mode: 'FIXED', days: [0], next: { from: '2027-01', mode: 'FLEXIBLE', days: [0, 6] } },
  people: [
    { id: 'w1', name: 'Farah <b>', employeeId: 'E-1', type: 'WORKER', own: FRIDAY },
    { id: 'w2', name: 'Ravi', employeeId: null, type: 'WORKER', own: null, next: { from: '2027-01', own: { mode: 'FLEXIBLE', days: [0] } } },
    { id: 'w3', name: 'Sunita', employeeId: 'E-3', type: 'SUPERVISOR', own: null }
  ],
  history: [
    { at: '2026-12-30T05:00:00Z', by: 'Asha Admin', what: 'person', person: 'Farah <b>', oldValue: null, newValue: FRIDAY, from: '2026-12' },
    { at: '2026-12-29T05:00:00Z', by: 'Asha Admin', what: 'days', person: null, oldValue: [0], newValue: [0, 6], from: '2027-01' },
    { at: '2026-12-29T05:00:00Z', by: 'Asha Admin', what: 'counting', person: null, oldValue: 'FIXED', newValue: 'FLEXIBLE', from: '2027-01' }
  ]
};
const PREVIEW = {
  month: '2026-12', started: true, checked: 3, offDaysInMonth: { before: 4, after: 4 },
  people: [{ id: 'w2', name: 'Ravi', employeeId: null, before: { offsAllowed: 4, absent: 3, leave: 0, payableDays: 24 }, after: { offsAllowed: 4, absent: 0, leave: 0, payableDays: 24 } }]
};

async function open(preview = PREVIEW) {
  const p = openPage('admin-weekly-offs.html', { answer: ({ url }) => (url === '/settings/weekly-offs' ? { body: DATA } : null) });
  await p.settle();
  const sent = [];
  p.page.App.apiFetch = async (url, opts = {}) => {
    sent.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : undefined });
    const body = url === '/settings/confirm-password' ? { confirmToken: 'ct', expiresInSec: 900 }
      : url === '/settings/weekly-offs/preview' ? preview
      : url === '/settings/weekly-offs' && !opts.method ? DATA : { changed: true };
    return { ok: true, status: 200, json: async () => body };
  };
  // The sandbox has no real form controls: the test says what is ticked.
  const form = { hMode: 'FLEXIBLE', hDay: [0], hFrom: 'this', pMode: 'FIXED', pDay: [5], pFrom: 'next' };
  p.page.checked = (name) => form[name];
  p.page.checkedDays = (name) => form[name];
  return { ...p, sent, form };
}

test('the rule, a waiting change, the people who differ and the history are told in plain words', async () => {
  const { $ } = await open();
  assert.equal($('hNow').textContent, 'Now: Sunday off for everyone.');
  assert.match($('hWait').innerHTML, /From 1 January 2027: <b>offs on any day: as many in a month as it has Sundays and Saturdays<\/b>/);
  const own = $('pOwn').innerHTML;
  assert.match(own, /<b>Farah &lt;b&gt;<\/b> \(E-1\): Friday off/, 'names are escaped');
  assert.match(own, /<b>Ravi<\/b>: the hospital's rule · from 1 January 2027: offs on any day: as many in a month as it has Sundays/);
  assert.doesNotMatch(own, /Sunita/, 'people on the hospital\'s rule are not listed');
  assert.equal((own.match(/data-back=/g) || []).length, 2);
  const hist = $('woHist').innerHTML;
  assert.match(hist, /Asha Admin · Farah &lt;b&gt;: the hospital's rule → Friday off · from December 2026/);
  assert.match(hist, /Hospital's off days: Sunday → Sunday and Saturday · from January 2027/);
  assert.match(hist, /Hospital's counting: the same days for everyone → offs on any day/);
  assert.match($('pList').innerHTML, /Sunita \(E-3\) · supervisor/);
});

test('a change for the hospital is checked first: the dialog shows who changes, then Save sends it with the password pass', async () => {
  const { page, $, sent, toasts } = await open();
  $('hSave').onclick();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([sent[0].method, sent[0].url, sent[0].body], ['POST', '/settings/weekly-offs/preview', { mode: 'FLEXIBLE', days: [0], from: 'this' }]);
  const box = $('woChange').innerHTML;
  assert.match(box, /For the hospital: offs on any day: as many in a month as it has Sundays/);
  assert.match(box, /From 1 December 2026\./);
  assert.match(box, /December 2026 has 4 such days: that many offs for each person, on any day \(now 4\)/);
  assert.match(box, /<b>1 of 3<\/b> people change/);
  assert.match(box, /<td>Ravi<\/td><td>3 → <b>0<\/b><\/td><td>0<\/td><td>24<\/td>/, 'absences become offs; payable days stay');
  assert.equal(sent.length, 1, 'nothing is saved before Save');
  $('woPassword').value = 'pw';
  await page.save();
  assert.deepEqual(sent.slice(1, 3).map((r) => r.method + ' ' + r.url), ['POST /settings/confirm-password', 'PUT /settings/weekly-offs']);
  assert.deepEqual([sent[2].body, sent[2].headers['X-Confirm-Token']], [{ mode: 'FLEXIBLE', days: [0], from: 'this', month: '2026-12' }, 'ct']);
  assert.deepEqual(toasts.at(-1), { msg: 'Weekly offs saved', type: 'success' });
});

test('a month that has not begun: the dialog says nothing recorded changes', async () => {
  const { $, form } = await open({ month: '2027-01', started: false, checked: 3, offDaysInMonth: { before: 5, after: 5 }, people: [] });
  Object.assign(form, { hMode: 'FIXED', hDay: [5], hFrom: 'next' });
  $('hSave').onclick();
  await new Promise((r) => setTimeout(r, 10));
  assert.match($('woChange').innerHTML, /For the hospital: Friday off for everyone<\/b><br>From 1 January 2027\.<br>January 2027 has 5 such days: that many paid off days for each person \(now 5\)\.<br>Nobody has attendance in that month yet/);
});

test('no day ticked, or all seven: refused on the page and nothing is asked of the server', async () => {
  const { $, sent, form } = await open();
  for (const days of [[], [0, 1, 2, 3, 4, 5, 6]]) {
    form.hDay = days;
    $('hSave').onclick();
    form.pDay = days;
    $('pSave').onclick();
  }
  assert.deepEqual(sent, []);
});

test('people get their own weekly off; "Back to the hospital\'s rule" asks for the person only', async () => {
  const { page, $, sent } = await open({ month: '2027-01', started: false, checked: 1, offDaysInMonth: null, people: [] });
  // Nobody ticked: refused.
  $('pSave').onclick();
  assert.deepEqual(sent, []);
  $('pOwn').listeners.click[0]({ target: { getAttribute: (k) => (k === 'data-back' ? 'w1' : null) } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent[0].body, { workerIds: ['w1'], rule: null, from: 'next' });
  assert.match($('woChange').innerHTML, /Farah &lt;b&gt;: back to the hospital's rule/);
  $('woPassword').value = 'pw';
  await page.save();
  assert.deepEqual([sent[2].method, sent[2].url, sent[2].body], ['PUT', '/settings/weekly-offs/people', { workerIds: ['w1'], rule: null, from: 'next', month: '2027-01' }]);
  // Ravi's own rule only starts next month: going back takes it away from this month.
  $('pOwn').listeners.click[0]({ target: { getAttribute: () => 'w2' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent.at(-1).body, { workerIds: ['w2'], rule: null, from: 'this' });
});

// Independent review, 30 Dec 2026.
test('review: with a change waiting for next month the form starts from that rule, so a second change does not undo it', async () => {
  const { page, $ } = await open();
  assert.deepEqual(JSON.parse(JSON.stringify(page.formRule())), { mode: 'FLEXIBLE', days: [0, 6] }, 'the rule chosen last, not this month\'s');
  assert.match($('hDays').innerHTML, /value="6" checked/);
  assert.equal($('hNow').textContent, 'Now: Sunday off for everyone.', 'the line above still tells this month');
});

test('review: the save names the month the dialog showed', async () => {
  const { page, $, sent } = await open();
  $('hSave').onclick();
  await new Promise((r) => setTimeout(r, 10));
  $('woPassword').value = 'pw';
  await page.save();
  assert.deepEqual(sent[2].body, { mode: 'FLEXIBLE', days: [0], from: 'this', month: '2026-12' });
});

test('review: "As before" is offered to a hospital that had it; own rules rest while it counts as before; a rule can be taken away in the people form', async () => {
  const classic = openPage('admin-weekly-offs.html', { answer: ({ url }) => (url === '/settings/weekly-offs' ? { body: { ...DATA, hadClassic: true, hospital: { mode: 'CLASSIC', days: [0], next: null }, people: [DATA.people[2]], history: [] } } : null) });
  await classic.settle();
  assert.equal(classic.$('hClassicWrap').style.display, '');
  assert.deepEqual([classic.$('pOpen').disabled, classic.$('pAsBefore').style.display], [true, '']);

  const { page, $, sent, form } = await open(); // FIXED now, a change waiting: own rules may be given
  assert.deepEqual([$('pOpen').disabled, $('pAsBefore').style.display, $('hClassicWrap').style.display], [false, 'none', 'none']);
  page.document.querySelectorAll = (sel) => (sel === 'input[name=pWho]:checked' ? [{ value: 'w1' }] : []);
  Object.assign(form, { pMode: 'NONE', pDay: [], pFrom: 'this' });
  $('pSave').onclick();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent[0].body, { workerIds: ['w1'], rule: null, from: 'this' });
  assert.match($('woChange').innerHTML, /1 person: back to the hospital's rule/);
});

test('review: the password pass ran out while the dialog was open: the field comes back', async () => {
  const { page, $, sent } = await open();
  $('hSave').onclick();
  await new Promise((r) => setTimeout(r, 10));
  $('woPassword').value = 'pw';
  await page.save();                      // a pass is held now
  $('hSave').onclick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal($('woPwWrap').style.display, 'none', 'not asked again within 15 minutes');
  page.confirmUntil = 0;                  // ... which run out while she reads the dialog
  await page.save();
  assert.equal($('woPwWrap').style.display, '');
  assert.equal(sent.filter((r) => r.method === 'PUT').length, 1, 'nothing more was saved');
});

// Owner 2026-12-30: many people off on the same day should be seen before the day comes.
test('the offs noted for the coming days are listed day by day with how many are off', async () => {
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const p = openPage('admin-weekly-offs.html', { answer: ({ url }) => (url === '/settings/weekly-offs' ? { body: DATA }
    : url.startsWith('/attendance/planned-offs?from=' + today + '&to=') ? { body: { plannedOffs: [
      { id: 'a', date: today, worker: { id: 'w1', name: 'Ravi' } }, { id: 'b', date: today, worker: { id: 'w2', name: 'Asha <i>' } }, { id: 'c', date: '2099-01-05', worker: { id: 'w3', name: 'Mohan' } }] } } : null) });
  await p.settle();
  const html = p.$('woComing').innerHTML;
  assert.match(html, /\(today\) · 2 off:<\/b> Ravi, Asha &lt;i&gt;/, 'names are escaped');
  assert.match(html, /· 1 off:<\/b> Mohan/);
  const none = openPage('admin-weekly-offs.html', { answer: ({ url }) => (url === '/settings/weekly-offs' ? { body: DATA } : url.startsWith('/attendance/planned-offs') ? { body: { plannedOffs: [] } } : null) });
  await none.settle();
  assert.match(none.$('woComing').innerHTML, /^None noted for the next two weeks\./);
});

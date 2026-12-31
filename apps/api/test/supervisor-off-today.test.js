'use strict';

// Supervisor Attendance, weekly offs (owner 2026-12-30): a person who is off today (their fixed
// weekly off, or an off noted in advance) is not ticked Present, so a quick Save does not
// mark them; the supervisor sees who is off today and tomorrow and how many offs are left, and
// may note "off tomorrow". A hospital counting as before sees none of this.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const RAVI = 'aaaaaaaa-0000-4000-8000-000000000002';
const NINA = 'aaaaaaaa-0000-4000-8000-000000000003';
const ASHA = 'aaaaaaaa-0000-4000-8000-000000000004';
const DAY = '2026-09-17', NEXT = '2026-09-18';
const row = (id, name, more = {}) => ({ worker: { id, name, employeeId: 'E' }, status: null, note: null, photoUrl: null, ...more });

async function open(rows, { answer = () => null, choose = [] } = {}) {
  const p = openPage('supervisor-attendance.html', { answer });
  await p.settle();
  const asked = [], confirms = [];
  p.page.App.confirmDialog = async (msg) => { confirms.push(msg); return true; };
  p.page.chooseDialog = async (msg, choices) => { asked.push({ msg, labels: Array.from(choices, (c) => c.label) }); return choose.shift(); };
  p.page.todayKey = () => DAY;
  p.page.loadAttendance = () => { p.reloaded = (p.reloaded || 0) + 1; };
  p.$('dateSelect').value = DAY;
  p.page.advancedMode = false;
  p.page.workers = rows;
  p.page.workerPhotos = {};
  p.requests.length = 0;
  return Object.assign(p, { asked, confirms });
}
// The radios the page wrote for a worker: which one is ticked (as a browser would show it).
const ticked = (p, id) => (new RegExp('name="att_' + id + '" id="att_' + id + '_(\\w+)" value="\\w+" checked').exec(p.$('workerList').innerHTML) || [])[1] || null;

test('a person who is off today is not ticked Present; the others still are, and Save sends only them', async () => {
  const p = await open([row(NINA, 'Nina', { offRule: 'FIXED', offToday: null }), row(RAVI, 'Ravi', { offRule: 'FIXED', offToday: 'weekly' }),
    row(ASHA, 'Asha', { offRule: 'FLEXIBLE', offToday: 'planned', offNotedBy: 'Sunita <S>', plannedOffId: 'po1', monthOffsAllowed: 4, monthOffsTaken: 1, monthOffsNoted: 1 })]);
  p.page.renderWorkers();
  assert.deepEqual([ticked(p, NINA), ticked(p, RAVI), ticked(p, ASHA)], ['PRESENT', null, null]);
  assert.equal(p.page.countPendingDefaultPresent(), 1);
  const html = p.$('workerList').innerHTML;
  assert.match(html, /<b>Weekly off today<\/b>/);
  assert.match(html, /<b>Off today<\/b> \(noted by Sunita &lt;S&gt;\) · Offs this month: 1 of 4 taken, 1 more noted/, 'the name of who noted it is escaped');
  assert.match(p.$('offStrip').innerHTML, /<b>Off today \(2 of 3\):<\/b> Ravi, Asha/);

  // Save: the browser has no radio ticked for the two who are off.
  p.page.document.querySelector = (sel) => {
    const m = /^input\[name="att_([^"]+)"\]:checked$/.exec(sel);
    return m && m[1] === NINA ? { value: 'PRESENT' } : null;
  };
  await p.page.submitAttendance();
  const bulk = p.requests.find((r) => r.url === '/attendance/bulk');
  assert.deepEqual(Array.from(bulk.body.records, (x) => [x.workerId, x.status]), [[NINA, 'PRESENT']]);
});

test('"All Present" leaves the people who are off today out, and says so; a tap on Present still marks one of them', async () => {
  const p = await open([row(NINA, 'Nina'), row(RAVI, 'Ravi', { offRule: 'FIXED', offToday: 'weekly' })]);
  const tickedNow = [];
  p.page.document.getElementById = (id) => (/^att_/.test(id) ? { set checked(v) { if (v) tickedNow.push(id); } } : p.$(id));
  await p.page.markAll('PRESENT');
  assert.equal(p.confirms[0], 'Mark ALL 1 workers as PRESENT? (1 off today is left out.)');
  assert.deepEqual(tickedNow, ['att_' + NINA + '_PRESENT']);
  p.page.onStatusChange(RAVI, 'PRESENT'); // he came to work after all
  assert.equal(p.page.getEffectiveStatusForWorker(p.page.workers[1]), 'PRESENT');
  assert.deepEqual(Object.keys(p.page.changes).sort(), [RAVI, NINA].sort(), 'both are now marks to save');
});

test('a hospital counting as before: nobody is off on the list, everyone is ticked Present as always', async () => {
  const p = await open([row(NINA, 'Nina'), row(RAVI, 'Ravi')]);
  p.page.renderWorkers();
  assert.deepEqual([ticked(p, NINA), ticked(p, RAVI)], ['PRESENT', 'PRESENT']);
  assert.doesNotMatch(p.$('workerList').innerHTML, /att-off-line|Note an off/);
  assert.equal(p.$('offStrip').style.display, 'none');
});

test('"Note an off": tomorrow is noted, and she is told who else is off that day', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FLEXIBLE', offToday: null, monthOffsAllowed: 4, monthOffsTaken: 2, monthOffsNoted: 0 })], {
    answer: (req) => (req.url === '/attendance/planned-offs' ? { status: 201, body: { id: 'po9', date: NEXT, alreadyNoted: false, othersOff: ['Asha', 'Mohan'] } } : null),
    choose: [NEXT, 'ok']
  });
  p.page.renderWorkers();
  assert.match(p.$('workerList').innerHTML, /Offs this month: 2 of 4 taken · <button type="button" class="att-off-btn" onclick="planOff\('aaaaaaaa-0000-4000-8000-000000000002'\)">Note an off<\/button>/);
  await p.page.planOff(RAVI);
  assert.equal(p.asked[0].msg, 'Ravi\nOffs this month: 2 of 4 taken.');
  assert.deepEqual(p.asked[0].labels, ['Off on Thu, 17 Sept', 'Off on Fri, 18 Sept', 'Another day', 'Cancel'].map((l) => l.replace('Sept', new Date(DAY + 'T00:00:00Z').toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' }))));
  assert.deepEqual([p.requests[0].method, p.requests[0].url, p.requests[0].body], ['POST', '/attendance/planned-offs', { workerId: RAVI, date: NEXT }]);
  assert.match(p.asked[1].msg, /^Ravi is off on Fri, 18 \w+\.\nAlso off that day \(2\): Asha, Mohan\.$/);
  assert.equal(p.reloaded, 1, 'the list is read again');
});

test('no offs left this month: she is asked first; a note is taken back with "Not off ... after all"', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FLEXIBLE', offToday: 'planned', plannedOffId: 'po1', monthOffsAllowed: 4, monthOffsTaken: 3, monthOffsNoted: 1 })], {
    answer: (req) => (req.method === 'DELETE' ? { body: { removed: true } } : { status: 201, body: { id: 'po2', alreadyNoted: false, othersOff: [] } }),
    choose: [NEXT, 'undo:po1']
  });
  await p.page.planOff(RAVI);
  assert.deepEqual(p.asked[0].labels.slice(0, 2).map((l) => l.replace(/ \d.*$/, '')), ['Not off on Thu,', 'Off on Fri,']);
  assert.equal(p.confirms[0], 'Ravi has no offs left this month (4 of 4). A day off now counts as an absence. Note it anyway?');
  assert.equal(p.requests[0].method, 'POST');
  await p.page.planOff(RAVI);
  assert.deepEqual([p.requests[1].method, p.requests[1].url], ['DELETE', '/attendance/planned-offs/po1']);
  assert.equal(p.toasts.at(-1).msg, 'Note taken back');
});

test('no connection: she is told the count is right either way, and nothing is ticked off', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FLEXIBLE', monthOffsAllowed: 4, monthOffsTaken: 0, monthOffsNoted: 0 })], { choose: [DAY] });
  await p.page.planOff(RAVI);
  assert.equal(p.toasts.at(-1).msg, 'No connection. Note it again later: the month is counted correctly either way.');
  assert.equal(p.reloaded, undefined);
  // The real helper throws when the network is gone (after its own message): she is told the same.
  p.page.App.supFetch = async () => { throw new TypeError('Failed to fetch'); };
  p.page.chooseDialog = async () => DAY;
  p.toasts.length = 0;
  await p.page.planOff(RAVI);
  assert.equal(p.toasts.at(-1).msg, 'No connection. Note it again later: the month is counted correctly either way.');
});

// Independent review, 30 Dec 2026.
test('review: an unsaved Absent tick survives a note for another day; a note for the list\'s day clears it', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FLEXIBLE', monthOffsAllowed: 4, monthOffsTaken: 0, monthOffsNoted: 0 })], {
    answer: () => ({ status: 201, body: { id: 'po1', alreadyNoted: false, othersOff: [] } }), choose: [NEXT, DAY]
  });
  p.page.onStatusChange(RAVI, 'ABSENT');
  await p.page.planOff(RAVI);
  assert.equal(p.page.changes[RAVI], 'ABSENT', 'off tomorrow: today he is still ticked Absent');
  await p.page.planOff(RAVI);
  assert.equal(p.page.changes[RAVI], undefined, 'off today: nothing stays ticked');
});

test('review: a photo or a work shift given to a person who is off today ticks them Present, so Save has a mark to carry it', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FIXED', offToday: 'weekly' }), row(NINA, 'Nina', { offRule: 'FIXED', offToday: 'weekly' }), row(ASHA, 'Asha')]);
  p.page.supCamTarget = RAVI;
  p.page.supCamClose = () => {};
  p.page.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
  p.page.applyPhotoBlobForTarget({ size: 1 });
  assert.equal(p.page.changes[RAVI], 'PRESENT');
  p.page.onWorkerWorkShiftChange(NINA, 'ws-2');
  assert.equal(p.page.changes[NINA], 'PRESENT');
  // A person not off, or already ticked otherwise, is left alone.
  p.page.onWorkerWorkShiftChange(ASHA, 'ws-2');
  assert.equal(p.page.changes[ASHA], undefined);
});

test('review: the off strip goes when the list empties; a list whose only unsaved people are off does not read the other rounds again each time', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FIXED', offToday: 'weekly' })]);
  p.page.renderWorkers();
  assert.equal(p.$('offStrip').style.display, '');
  p.page.workers = [];
  p.page.renderWorkers();
  assert.equal(p.$('offStrip').style.display, 'none');

  const offOnly = [row(RAVI, 'Ravi', { offToday: 'weekly' }), { ...row(NINA, 'Nina'), status: 'PRESENT' }];
  assert.equal(p.page.wantsOtherBuckets(offOnly, 'ctx'), true, 'the first time it looks');
  p.page.noOtherBuckets('ctx');
  assert.equal(p.page.wantsOtherBuckets(offOnly, 'ctx'), false, 'it found nothing: not again for this day and floor');
  assert.equal(p.page.wantsOtherBuckets(offOnly, 'other day'), true);
  assert.equal(p.page.wantsOtherBuckets([row(RAVI, 'Ravi', { offToday: 'weekly' }), row(NINA, 'Nina')], 'ctx'), true, 'someone not off is unsaved: as before');
  assert.equal(p.page.wantsOtherBuckets([{ ...row(NINA, 'Nina'), status: 'PRESENT' }], 'ctx'), false, 'everyone saved: as before');
});

// ── A holiday (owner 2026-12-30): one quick Save must not mark the whole team as working on it ──
test('on a full holiday nobody is ticked, in every hospital; the banner names it; Save sends only the people she ticks', async () => {
  const p = await open([row(NINA, 'Nina'), row(RAVI, 'Ravi'), { ...row(ASHA, 'Asha'), status: 'PRESENT' }]); // a hospital counting as before
  p.page.dayHoliday = { name: 'Diwali <b>', type: 'full' };
  p.page.renderWorkers();
  assert.deepEqual([ticked(p, NINA), ticked(p, RAVI), ticked(p, ASHA)], [null, null, 'PRESENT'], 'a saved mark stays as it is');
  assert.equal(p.page.countPendingDefaultPresent(), 0);
  assert.match(p.$('offStrip').innerHTML, /<b>Holiday: Diwali &lt;b&gt;\.<\/b> Nobody is ticked\. Tick only the people who are working today\./);
  p.page.onStatusChange(RAVI, 'PRESENT'); // Ravi works on the holiday
  p.page.document.querySelector = (sel) => {
    const m = /^input\[name="att_([^"]+)"\]:checked$/.exec(sel);
    return m && m[1] === RAVI ? { value: 'PRESENT' } : m && m[1] === ASHA ? { value: 'PRESENT' } : null;
  };
  await p.page.submitAttendance();
  const bulk = p.requests.find((r) => r.url === '/attendance/bulk');
  assert.deepEqual(Array.from(bulk.body.records, (x) => [x.workerId, x.status]), [[RAVI, 'PRESENT']], 'Nina is not sent; Asha was saved already');
});

test('on a holiday "All Present" still marks the whole team, after saying what that means', async () => {
  const p = await open([row(NINA, 'Nina'), row(RAVI, 'Ravi')]);
  p.page.dayHoliday = { name: 'Diwali', type: 'full' };
  const tickedNow = [];
  p.page.document.getElementById = (id) => (/^att_/.test(id) ? { set checked(v) { if (v) tickedNow.push(id); } } : p.$(id));
  await p.page.markAll('PRESENT');
  assert.equal(p.confirms[0], 'It is a holiday (Diwali): everyone marked Present counts as working on it.\nMark ALL 2 workers as PRESENT?');
  assert.equal(tickedNow.length, 2);
});

test('a half-day holiday is a working day: everyone is ticked as usual and the banner says so; no holiday: nothing changes', async () => {
  const p = await open([row(NINA, 'Nina')]);
  p.page.dayHoliday = { name: 'Founders day', type: 'half' };
  p.page.renderWorkers();
  assert.equal(ticked(p, NINA), 'PRESENT');
  assert.match(p.$('offStrip').innerHTML, /<b>Half-day holiday: Founders day\.<\/b>/);
  p.page.dayHoliday = null;
  p.page.renderWorkers();
  assert.deepEqual([ticked(p, NINA), p.$('offStrip').style.display], ['PRESENT', 'none']);
});

// ── Swapped off (owner 2026-12-30) ──
test('a person with fixed off days can have a swapped off noted: no count of offs is asked, and the dialog says what it is', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FIXED', offToday: null, offTomorrow: false })], {
    answer: () => ({ status: 201, body: { id: 'po1', alreadyNoted: false, othersOff: [] } }), choose: [DAY]
  });
  p.page.renderWorkers();
  assert.match(p.$('workerList').innerHTML, /onclick="planOff\('aaaaaaaa-0000-4000-8000-000000000002'\)">Swapped off<\/button>/);
  await p.page.planOff(RAVI);
  assert.equal(p.asked[0].msg, 'Ravi\nA day off in place of a weekly off they work this month. It then reads Off, not Absent; the pay is the same.');
  assert.equal(p.confirms.length, 0, 'no "no offs left" question for fixed off days');
  assert.deepEqual(p.requests[0].body, { workerId: RAVI, date: DAY });
  // On their own weekly off there is nothing to swap for that day.
  const off = await open([row(RAVI, 'Ravi', { offRule: 'FIXED', offToday: 'weekly', offTomorrow: false })], { choose: [null] });
  await off.page.planOff(RAVI);
  assert.deepEqual(off.asked[0].labels.map((l) => l.replace(/ on .*$/, '')), ['Off', 'Another day', 'Cancel'], 'only the next day and another day are offered');
});

test('review: a "no photo" reason given for a person who is off today ticks them Present, as a photo does', async () => {
  const p = await open([row(RAVI, 'Ravi', { offRule: 'FIXED', offToday: 'weekly' })]);
  p.page.supCamTarget = RAVI;
  p.page.supCamClose = () => {};
  p.page.App.promptDialog = async () => 'lens broken';
  await p.page.supCamNoPhoto();
  assert.equal(p.page.changes[RAVI], 'PRESENT');
  assert.equal(p.page.noSelfieReasons[RAVI], 'Camera not working: lens broken');
});

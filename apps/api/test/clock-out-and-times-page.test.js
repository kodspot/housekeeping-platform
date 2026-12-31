'use strict';

// Supervisor Attendance (owner 31 Dec 2026): "Clock out all" ticks the people whose own work
// shift is over and leaves those still working; a wrong start or finish is corrected on the
// person's card. Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const [ASHA, RAVI] = [1, 2].map((n) => 'aaaaaaaa-0000-4000-8000-00000000000' + n);
const TODAY = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const ist = (day, hhmm) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();

async function open(rows, answer) {
  const p = openPage('supervisor-attendance.html', { answer });
  await p.settle();
  p.page.App.confirmDialog = async () => { p.confirmed = true; return p.no !== true; };
  p.page.loadAttendance = async () => {};
  p.$('dateSelect').value = TODAY;
  p.page.advancedMode = p.page.clockTimes = true;
  p.page.workers = rows;
  p.sent = () => p.requests.filter((r) => r.method !== 'GET' && r.url.indexOf('/time') >= 0).map((r) => [r.method, r.url, r.body]);
  p.requests.length = 0;
  return p;
}
const row = (id, name, more) => ({ attendanceId: 'att-' + name, worker: { id, name }, status: 'PRESENT', ...more });

test('"Clock out all": still working is not ticked; whoever is ticked early goes with the reason', async () => {
  // Work shifts that end two hours ago and in two hours, whatever the time of the test.
  const end = (h) => { const t = new Date(Date.now() + 5.5 * 3600000 + h * 3600000); return { over: t.toISOString().slice(0, 10), endHour: t.getUTCHours(), endMin: t.getUTCMinutes() }; };
  const p = await open([row(ASHA, 'Asha', { workShift: { id: 'over' } }), row(RAVI, 'Ravi', { workShift: { id: 'running' } })], () => ({ body: { success: true } }));
  p.page.punchStatus = { [ASHA]: { lastPunchType: 'IN', lastPunchTime: ist(TODAY, '00:00') }, [RAVI]: { lastPunchType: 'IN', lastPunchTime: ist(TODAY, '00:00') } };
  p.page.shiftEndAt = (id) => Date.now() + (id === ASHA ? -2 : 2) * 3600000;
  p.page.workShifts = [{ id: 'over', ...end(-2) }, { id: 'running', ...end(2) }];
  let sheet;
  p.page.clockOutSheet = async (list) => { sheet = Array.from(list, (w) => [w.name, w.early]); return p.pick; };

  p.pick = null; // closed
  await p.page.punchOutAll();
  assert.deepEqual(sheet, [['Asha', false], ['Ravi', true]]);
  assert.deepEqual(p.sent(), []);

  p.pick = { ids: { [ASHA]: 1 }, reason: '' };
  await p.page.punchOutAll();
  const out = (id, more) => ['POST', '/time-punch/bulk', { date: TODAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [id], ...more }];
  assert.deepEqual(p.sent(), [out(ASHA)]);

  p.page.punchStatus[ASHA].lastPunchType = 'IN'; // the list read again would say it; here she starts over
  p.requests.length = 0;
  p.pick = { ids: { [ASHA]: 1, [RAVI]: 1 }, reason: 'floor closed' };
  await p.page.punchOutAll();
  assert.deepEqual(p.sent(), [out(ASHA), out(RAVI, { note: 'Early OUT: floor closed' })]);
  assert.equal(p.confirmed, undefined, 'one question, not two');
});

test('the end of a work shift over midnight is on the next morning', async () => {
  const p = await open([row(ASHA, 'Asha', { workShift: { id: 'night' } })]);
  p.page.workShifts = [{ id: 'night', startHour: 22, startMin: 0, endHour: 6, endMin: 30 }];
  assert.equal(new Date(p.page.shiftEndAt(ASHA, '2026-09-17')).toISOString(), ist('2026-09-18', '06:30'));
});

test('the card shows start and finish, and only what was changed is sent, with the reason', async () => {
  const w = row(ASHA, 'Asha', { firstIn: ist(TODAY, '00:01'), lastOut: null });
  const p = await open([w], () => ({ body: { success: true } }));
  assert.match(p.page.timesLine(w), /Start <strong>12:01am<\/strong> · at work .*Correct/);
  assert.match(p.page.timesLine({ ...w, lastOut: ist(TODAY, '00:05') }), /Finish <strong>12:05am<\/strong>/);
  assert.doesNotMatch(p.page.timesLine({ ...w, adminLocked: true }), /button/, 'the admin\'s day is the admin\'s to correct');
  assert.match(p.page.timesLine({ ...w, timesCorrected: { by: 'Sup <b>', at: ist(TODAY, '00:03'), reason: 'x' } }), /Corrected by Sup &lt;b&gt;, 12:03am/);
  assert.equal(p.page.timesLine({ ...w, status: 'LEAVE' }), '');
  p.page.clockTimes = false;
  assert.equal(p.page.timesLine(w), '', 'a hospital that does not keep times sees nothing new');

  p.page.clockTimes = true;
  p.page.timesDialog = async () => ({ times: { start: '00:00', finish: '' }, reason: 'came earlier' });
  await p.page.correctTimes(ASHA);
  assert.deepEqual(p.sent(), [['PUT', '/attendance/att-Asha/times', { reason: 'came earlier', start: ist(TODAY, '00:00') }]]);

  p.requests.length = 0;
  p.page.timesDialog = async () => ({ times: { start: '00:01', finish: '' }, reason: 'nothing' });
  await p.page.correctTimes(ASHA);
  assert.deepEqual(p.sent(), [], 'nothing changed, nothing sent');

  p.no = true; // a finish before the start would be the next day: she is asked, and says no
  p.page.timesDialog = async () => ({ times: { start: '00:01', finish: '00:00' }, reason: 'typing mistake' });
  await p.page.correctTimes(ASHA);
  assert.equal(p.confirmed, true);
  assert.deepEqual(p.sent(), []);
});

test('the card follows a clock-out and a clock-in at once', async () => {
  const w = row(ASHA, 'Asha', { firstIn: ist(TODAY, '00:01'), lastOut: null });
  const p = await open([w], (req) => (req.url === '/time-punch' ? { body: { success: true, punch: { punchTime: ist(TODAY, '00:09') }, attendance: req.body.punchType === 'OUT' ? { firstIn: ist(TODAY, '00:01'), lastOut: ist(TODAY, '00:05'), finishAssumed: false } : null } } : null));
  p.page.punchStatus = { [ASHA]: { lastPunchType: 'IN', lastPunchTime: ist(TODAY, '00:01') } };
  p.page.App.promptDialog = async () => 'test';
  await p.page.punchWorker(ASHA, 'OUT');
  assert.match(p.page.timesLine(p.page.workers[0]), /Finish <strong>12:05am<\/strong>/);
  await p.page.punchWorker(ASHA, 'IN'); // she came back
  assert.match(p.page.timesLine(p.page.workers[0]), /at work/);
  assert.equal(p.page.workers[0].firstIn, ist(TODAY, '00:01'), 'the start of the day stays');
});

test('"Clock out all" with the network lost half way: the page says who is out, and a second try leaves them out', async () => {
  const p = await open([row(ASHA, 'Asha'), row(RAVI, 'Ravi')], () => ({ body: { success: true } }));
  p.page.punchStatus = { [ASHA]: { lastPunchType: 'IN', lastPunchTime: ist(TODAY, '00:00') }, [RAVI]: { lastPunchType: 'IN', lastPunchTime: ist(TODAY, '00:00') } };
  p.page.workShifts = [{ id: 'x', startHour: 0, startMin: 0, endHour: 23, endMin: 59 }];
  p.page.fallbackWorkShiftId = 'x';
  p.page.shiftEndAt = (id) => Date.now() + (id === ASHA ? -2 : 2) * 3600000;
  p.page.clockOutSheet = async () => ({ ids: { [ASHA]: 1, [RAVI]: 1 }, reason: 'floor closed' });
  const fetch = p.page.App.supFetch;
  let lost = true;
  p.page.App.supFetch = async (url, opts) => { if (lost && opts && /Early OUT/.test(opts.body)) throw new Error('no network'); return fetch(url, opts); };
  await p.page.punchOutAll();
  assert.match(p.toasts.at(-1).msg, /^1 clocked out, 1 not\./);
  lost = false;
  p.requests.length = 0;
  await p.page.punchOutAll();
  assert.deepEqual(p.sent().map((r) => Array.from(r[2].workerIds)), [[RAVI]]);
});

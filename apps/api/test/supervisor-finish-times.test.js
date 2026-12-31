'use strict';

// Supervisor Attendance, clock-out (owner decisions 2026-12-30; bugs A1, W6).
// - "Clock out all" clocks out everyone still clocked in on the list, in one tap.
// - Long after the work shift ended (the next morning) the server asks for the finish time
//   instead of taking "now"; the page asks "When did they finish?" with a reason.
// - Today's list names yesterday's workers who were never clocked out.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const RAVI = 'aaaaaaaa-0000-4000-8000-000000000002';
const NINA = 'aaaaaaaa-0000-4000-8000-000000000003';
const ASHA = 'aaaaaaaa-0000-4000-8000-000000000001';
const DAY = '2026-09-17';
const ist = (day, hhmm) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();

async function page(answer) {
  const p = openPage('supervisor-attendance.html', { answer });
  await p.settle(); // the page's own start-up sets today's date first
  const asked = { finish: [], half: [] };
  p.page.App.confirmDialog = async () => true;
  p.page.finishTimesDialog = async (list, defaultTime) => { asked.finish.push({ names: Array.from(list, (w) => w.name), defaultTime }); return asked.reply; };
  p.page.askHalfDay = async (name, s) => { asked.half.push([name, s.status]); };
  p.page.loadAttendance = async () => {};
  p.page.loadSelfCheckin = () => {};
  p.$('dateSelect').value = DAY;
  p.page.advancedMode = true;
  p.page.clockTimes = true; // the hospital keeps clock times (Settings)
  p.page.workers = [
    { worker: { id: RAVI, name: 'Ravi' }, status: 'PRESENT' },
    { worker: { id: NINA, name: 'Nina' }, status: 'PRESENT' },
    { worker: { id: ASHA, name: 'Asha' }, status: 'PRESENT' }
  ];
  p.page.punchStatus = {
    [RAVI]: { lastPunchType: 'IN', lastPunchTime: ist(DAY, '09:00') },
    [NINA]: { lastPunchType: 'IN', lastPunchTime: ist(DAY, '09:25') },
    [ASHA]: { lastPunchType: 'OUT', lastPunchTime: ist(DAY, '13:00') }
  };
  return { p, asked, sent: () => p.requests.filter((r) => r.method === 'POST').map((r) => [r.url, r.body]) };
}

test('"Clock out all" clocks out only those still clocked in, then asks about short hours', async () => {
  const { p, asked, sent } = await page((req) => (req.url === '/time-punch/bulk'
    ? { body: { success: true, punchCount: 2, markSuggestions: [{ workerId: NINA, attendanceId: 'att-n', status: 'HALF_DAY', halfDayType: 'FIRST_HALF', workedMins: 200, expectedMins: 480 }] } } : null));
  p.requests.length = 0;
  await p.page.punchOutAll();
  assert.deepEqual(sent(), [['/time-punch/bulk', { date: DAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [RAVI, NINA] }]]);
  assert.deepEqual(asked.half, [['Nina', 'HALF_DAY']]);
  assert.ok(p.toasts.some((t) => t.msg === 'Punched OUT 2 workers'));
});

test('long after the shift ended, "Clock out all" asks when they finished and sends each real time with the reason', async () => {
  const { p, asked, sent } = await page((req) => {
    if (req.url !== '/time-punch/bulk') return null;
    return req.body.punchTime ? { body: { success: true } } : { status: 400, body: { error: 'Enter the time they finished.', code: 'FINISH_TIME_NEEDED', shiftEnd: ist(DAY, '17:00') } };
  });
  asked.reply = { times: { [RAVI]: '17:00', [NINA]: '18:30' }, reason: 'forgot to clock out' };
  p.requests.length = 0;
  await p.page.punchOutAll();
  assert.deepEqual(asked.finish, [{ names: ['Ravi', 'Nina'], defaultTime: '17:00' }], 'the sheet starts from the end of the work shift');
  assert.deepEqual(sent().slice(1), [
    ['/time-punch/bulk', { date: DAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [RAVI], punchTime: ist(DAY, '17:00'), note: 'Finish entered later: forgot to clock out' }],
    ['/time-punch/bulk', { date: DAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [NINA], punchTime: ist(DAY, '18:30'), note: 'Finish entered later: forgot to clock out' }]
  ]);
});

test('one worker\'s Punch OUT the next morning asks the same; closing the sheet clocks nobody', async () => {
  const { p, asked, sent } = await page((req) => (req.url === '/time-punch'
    ? { status: 400, body: { error: 'Enter the time they finished.', code: 'FINISH_TIME_NEEDED', shiftEnd: ist(DAY, '17:00') } } : { body: { success: true } }));
  asked.reply = null;
  p.requests.length = 0;
  await p.page.punchWorker(RAVI, 'OUT');
  assert.equal(asked.finish.length, 1);
  assert.deepEqual(sent().map((x) => x[0]), ['/time-punch'], 'nothing more is sent');

  asked.reply = { times: { [RAVI]: '17:45' }, reason: 'left with the last room' };
  await p.page.punchWorker(RAVI, 'OUT');
  assert.deepEqual(sent().pop(), ['/time-punch/bulk', { date: DAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [RAVI], punchTime: ist(DAY, '17:45'), note: 'Finish entered later: left with the last room' }]);
});

test('a night shift\'s finish typed as a morning time is the morning after the clock-in', async () => {
  const { p } = await page(() => null);
  assert.equal(p.page.finishInstant(DAY, '07:00', ist(DAY, '21:00')).toISOString(), ist('2026-09-18', '07:00'));
  assert.equal(p.page.finishInstant(DAY, '17:30', ist(DAY, '09:00')).toISOString(), ist(DAY, '17:30'));
});

test('today\'s list names yesterday\'s workers who were never clocked out', async () => {
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() + 5.5 * 3600000 - 86400000).toISOString().slice(0, 10);
  const { p } = await page((req) => (req.url.indexOf('/time-punch/status?date=' + yesterday) === 0
    ? { body: { workers: [{ id: RAVI, name: 'Ravi', status: 'CLOCKED_IN', lastPunchTime: ist(yesterday, '09:00') }, { id: NINA, name: 'Nina', status: 'CLOCKED_OUT' }, { id: 'someone-else', name: 'Other floor', status: 'CLOCKED_IN' }] } } : null));
  await p.page.loadOpenFinishes(today, 'GENERAL');
  assert.match(p.$('openFinishes').innerHTML, /Yesterday: no clock-out for Ravi\./);
  assert.ok(!/Nina|Other floor/.test(p.$('openFinishes').innerHTML), 'only her own workers who are still open');

  await p.page.loadOpenFinishes(DAY, 'GENERAL'); // looking at another day: no notice
  assert.equal(p.$('openFinishes').style.display, 'none');
});

// ── Review findings (30 Dec), each failing before its fix ──

test('"Clock out all" leaves out a worker whose mark is no longer Present (corrected to Leave or Absent)', async () => {
  const { p, sent } = await page((req) => (req.url === '/time-punch/bulk' ? { body: { success: true, markSuggestions: [] } } : null));
  p.page.workers[1].status = 'LEAVE'; // Nina was ticked Present by mistake, then corrected
  p.requests.length = 0;
  await p.page.punchOutAll();
  assert.deepEqual(sent()[0][1].workerIds, [RAVI], 'one worker on Leave must not block the others');
});

test('a finish time entered later asks "Present or Half day" too, when the hours are short', async () => {
  const { p, asked } = await page((req) => {
    if (req.url !== '/time-punch/bulk') return null;
    return req.body.punchTime
      ? { body: { success: true, markSuggestions: req.body.workerIds.includes(RAVI) ? [{ workerId: RAVI, attendanceId: 'att-r', status: 'HALF_DAY', halfDayType: 'FIRST_HALF', workedMins: 120, expectedMins: 480 }] : [] } }
      : { status: 400, body: { error: 'Enter the time they finished.', code: 'FINISH_TIME_NEEDED', shiftEnd: ist(DAY, '17:00') } };
  });
  asked.reply = { times: { [RAVI]: '11:00', [NINA]: '17:00' }, reason: 'forgot' };
  await p.page.punchOutAll();
  assert.deepEqual(asked.half, [['Ravi', 'HALF_DAY']]);
});

test('yesterday\'s missing clock-outs are asked for once per day and list, and only the open ones are fetched', async () => {
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const { p } = await page((req) => (req.url.indexOf('/time-punch/status') === 0 ? { body: { workers: [{ id: RAVI, name: 'Ravi', status: 'CLOCKED_IN', lastPunchTime: ist(DAY, '09:00') }] } } : null));
  p.requests.length = 0;
  await p.page.loadOpenFinishes(today, 'GENERAL');
  await p.page.loadOpenFinishes(today, 'GENERAL'); // the list is loaded again (pull to refresh, a Save)
  const asks = p.requests.filter((r) => r.url.indexOf('/time-punch/status') === 0);
  assert.equal(asks.length, 1, 'not on every load');
  assert.match(asks[0].url, /&open=1$/);
  assert.match(p.$('openFinishes').innerHTML, /no clock-out for Ravi/);
});

'use strict';

// Supervisor Attendance, Save (owner 2026-12-30): the supervisor may arrive after her workers.
// Where the hospital keeps clock times, saving workers as Present after their work shift began
// (or for a day that is not today) asks "When did they start work?", together or one by one.
// Run in node with test/page-sandbox.js. The tests save a past day, so the question does not
// depend on the hour the tests run at.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const RAVI = 'aaaaaaaa-0000-4000-8000-000000000002';
const NINA = 'aaaaaaaa-0000-4000-8000-000000000003';
const ASHA = 'aaaaaaaa-0000-4000-8000-000000000001';
const DAY = '2026-09-17';

async function saveWith(rows, { checked = {}, pick, mode = true, clockTimes = mode } = {}) {
  const p = openPage('supervisor-attendance.html', {
    answer: (req) => (req.url === '/attendance/bulk' ? { body: { success: true } } : null)
  });
  await p.settle();
  const asked = [];
  p.page.App.promptDialog = async () => 'phone off';
  p.page.App.confirmDialog = async () => true;
  p.page.startTimesDialog = async (list, defaultTime, allowNow) => { asked.push({ names: Array.from(list, (w) => w.name), defaultTime, allowNow }); return typeof pick === 'function' ? pick() : pick; };
  p.page.document.querySelector = (sel) => {
    const m = /^input\[name="att_([^"]+)"\]:checked$/.exec(sel);
    return m ? { value: checked[m[1]] || 'PRESENT' } : null;
  };
  p.$('dateSelect').value = DAY;
  p.page.advancedMode = mode;
  p.page.clockTimes = clockTimes; // a hospital that keeps clock times (Settings)
  p.page.workShifts = [{ id: 'ws-day', name: 'Day 9-5', startHour: 9, startMin: 0, endHour: 17, endMin: 0, graceMinutes: 10 }];
  p.page.selectedTopWorkShiftId = 'ws-day';
  p.page.workers = rows;
  p.page.workerPhotos = {};
  p.requests.length = 0;
  await p.page.submitAttendance();
  const bulk = p.requests.find((r) => r.url === '/attendance/bulk');
  return { asked, toasts: p.toasts.map((t) => t.msg), records: bulk ? Array.from(bulk.body.records, (r) => [r.workerId, r.status, r.startTime || null]) : null };
}
const fresh = (id, name) => ({ worker: { id, name }, status: null, note: null, photoUrl: null });
const saved = (id, name, status = 'PRESENT') => ({ worker: { id, name }, status, note: null, photoUrl: '/images/uploads/o/p.webp', workShift: { id: 'ws-day' } });
const ist = (hhmm) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();

test('9:00 for most and 9:25 for Nina: each new Present mark carries its own start time', async () => {
  const r = await saveWith([fresh(RAVI, 'Ravi'), fresh(NINA, 'Nina'), saved(ASHA, 'Asha')], { pick: { [RAVI]: '09:00', [NINA]: '09:25' } });
  assert.deepEqual(r.asked, [{ names: ['Ravi', 'Nina'], defaultTime: '09:00', allowNow: false }], 'asked once, only for the new workers, starting from the shift start');
  assert.deepEqual(r.records, [[RAVI, 'PRESENT', ist('09:00')], [NINA, 'PRESENT', ist('09:25')]]);
});

test('workers marked Absent, and marks that stay Present, are not asked about', async () => {
  const r = await saveWith([fresh(RAVI, 'Ravi'), saved(ASHA, 'Asha', 'ABSENT')], { checked: { [RAVI]: 'ABSENT', [ASHA]: 'PRESENT' }, pick: { [ASHA]: '10:15' } });
  assert.deepEqual(r.asked.map((a) => a.names), [['Asha']], 'Absent changed to Present starts work too');
  assert.deepEqual(r.records, [[RAVI, 'ABSENT', null], [ASHA, 'PRESENT', ist('10:15')]]);
});

test('closing the question saves nothing; "They started just now" sends no time', async () => {
  const closed = await saveWith([fresh(RAVI, 'Ravi')], { pick: null });
  assert.equal(closed.records, null);
  const now = await saveWith([fresh(RAVI, 'Ravi')], { pick: 'NOW' });
  assert.deepEqual(now.records, [[RAVI, 'PRESENT', null]]);
});

test('a hospital that keeps no clock times (basic mode) is not asked', async () => {
  const r = await saveWith([fresh(RAVI, 'Ravi')], { pick: { [RAVI]: '09:00' }, mode: false });
  assert.equal(r.asked.length, 0);
  assert.deepEqual(r.records, [[RAVI, 'PRESENT', null]]);
});

// Review finding (30 Dec): on a night work shift (22:00-06:00) a start typed after midnight
// (00:30) was saved on the attendance day's own morning, about 21 hours before the shift began.
test('night work shift: a start time after midnight belongs to the next morning', async () => {
  const p = openPage('supervisor-attendance.html', { answer: (req) => (req.url === '/attendance/bulk' ? { body: { success: true } } : null) });
  await p.settle();
  p.page.App.promptDialog = async () => 'x';
  p.page.App.confirmDialog = async () => true;
  p.page.startTimesDialog = async () => ({ [RAVI]: '22:10', [NINA]: '00:30' });
  p.page.document.querySelector = (sel) => (/^input\[name="att_/.test(sel) ? { value: 'PRESENT' } : null);
  p.$('dateSelect').value = DAY;
  p.page.advancedMode = true;
  p.page.clockTimes = true; // the hospital keeps clock times (Settings)
  p.page.workShifts = [{ id: 'ws-night', name: 'Night', startHour: 22, startMin: 0, endHour: 6, endMin: 0, graceMinutes: 10 }];
  p.page.selectedTopWorkShiftId = 'ws-night';
  p.page.workers = [fresh(RAVI, 'Ravi'), fresh(NINA, 'Nina')];
  p.page.workerPhotos = {};
  p.requests.length = 0;
  await p.page.submitAttendance();
  const bulk = p.requests.find((r) => r.url === '/attendance/bulk');
  assert.deepEqual(Array.from(bulk.body.records, (r) => r.startTime), [ist('22:10'), new Date('2026-09-18T00:30:00+05:30').toISOString()]);
});

// Review finding (30 Dec): the supervisor's own "mark me present" said "marked" when the
// server had kept a mark the admin set for her.
test('the supervisor\'s own mark: when the admin\'s mark was kept, she is told and nothing says "marked"', async () => {
  const p = openPage('supervisor-attendance.html', {
    answer: (req) => (req.url === '/attendance/bulk' ? { body: { success: true, kept: [{ workerId: 'sup-own', status: 'ABSENT', by: 'Admin', locked: true }] } } : null)
  });
  await p.settle();
  p.$('dateSelect').value = DAY;
  p.page.advancedMode = false;
  p.page.myWorker = { id: 'sup-own', name: 'Meena' };
  p.toasts.length = 0;
  await p.page.markSelfPresent();
  const said = p.toasts.map((t) => t.msg);
  assert.deepEqual(said, ['Your attendance was set to Absent by the admin. Ask the admin to change it.']);
});

// The live hospital, 31 Dec 2026: Advanced mode, but nobody uses clock times.
test('a hospital that does not keep clock times is never asked for a start time, however late the Save', async () => {
  const r = await saveWith([fresh(RAVI, 'Ravi')], { clockTimes: false });
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.records, [[RAVI, 'PRESENT', null]], 'saved at once, with no time');
});

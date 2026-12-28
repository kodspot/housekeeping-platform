'use strict';

// Admin attendance edit box (admin-attendance.html, loadEditTimingFields), run in node with
// test/page-sandbox.js. Bug A28: since A7 a supervisor can use any break the hospital set up in
// its work shifts (e.g. "Lunch"), but the edit box knew only "Tea Break" and "Lunch Break". A
// "Lunch" punch was read as a clock-in or clock-out: its start filled the check-out box, and a
// save with changed times dropped the break (the server replaces the day's punches).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const WORKER = '5a1d0c2e-0000-4000-8000-0000000000a1';
const DATE = '2026-12-24';
const at = (hhmm) => new Date(`${DATE}T${hhmm}:00+05:30`).toISOString(); // India time
const punch = (punchType, hhmm, note = null) => ({ punchType, punchTime: at(hhmm), note });

// The hospital's work shift has a "Tea Break" and a "Lunch" (custom name, as schema.prisma shows).
const WORK_SHIFTS = {
  shifts: [{
    id: '5a1d0c2e-0000-4000-8000-0000000000b1', name: 'Day', startHour: 9, startMin: 0, endHour: 18, endMin: 0,
    breaks: [{ name: 'Tea Break', startHour: 11, startMin: 0, durationMins: 15 }, { name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }]
  }],
  defaultWorkShiftId: null
};

async function editBox(punches, workShifts = WORK_SHIFTS) {
  const p = openPage('admin-attendance.html', {
    answer: (req) => {
      if (req.url === '/attendance/work-shifts') return { body: workShifts };
      if (req.url === '/shift-config') return { body: [{ shift: 'GENERAL', startHour: 9, startMin: 0, endHour: 18, endMin: 0 }] };
      if (req.url.startsWith('/time-punch?')) return { body: { punches, count: punches.length } };
      if (req.url === '/attendance/admin-edit-full') return { body: { ok: true } };
      return { body: {} };
    }
  });
  p.page.document.querySelector = () => ({ innerHTML: '' }); // the daily table's header row
  await p.settle();
  p.page._dailyRecordMap.k = { workerId: WORKER, workerName: 'Asha', date: DATE, status: 'PRESENT', currentShift: 'GENERAL' };
  await p.page.openAttendanceEditModal('k');
  return p;
}

const boxes = (p) => ({
  checkIn: p.$('editAttCheckIn').value, checkOut: p.$('editAttCheckOut').value,
  teaStart: p.$('editAttTeaStart').value, teaEnd: p.$('editAttTeaEnd').value,
  lunchStart: p.$('editAttLunchStart').value, lunchEnd: p.$('editAttLunchEnd').value
});

test('a custom-named break is shown as a break, not as the check-out (A28)', async () => {
  // Mid-day: clocked in 09:00, took "Lunch" 13:00-13:30, not clocked out yet.
  const p = await editBox([punch('IN', '09:00'), punch('OUT', '13:00', 'Lunch'), punch('IN', '13:30', 'Lunch')]);
  assert.deepEqual(boxes(p), { checkIn: '09:00', checkOut: '', teaStart: '', teaEnd: '', lunchStart: '13:00', lunchEnd: '13:30' });
});

test('saving a changed check-in keeps the custom-named break (A28)', async () => {
  const p = await editBox([
    punch('IN', '09:00'), punch('OUT', '11:00', 'Tea Break'), punch('IN', '11:15', 'Tea Break'),
    punch('OUT', '13:00', 'Lunch'), punch('IN', '13:30', 'Lunch'), punch('OUT', '18:00')
  ]);
  assert.deepEqual(boxes(p), { checkIn: '09:00', checkOut: '18:00', teaStart: '11:00', teaEnd: '11:15', lunchStart: '13:00', lunchEnd: '13:30' });
  p.$('editAttCheckIn').value = '09:15';
  p.$('editAttReason').value = 'came late';
  await p.page.saveAttendanceEdit();
  const sent = p.requests.find((r) => r.method === 'POST' && r.url === '/attendance/admin-edit-full');
  assert.ok(sent, 'the edit was sent');
  assert.equal(sent.body.checkInTime, '09:15');
  assert.equal(sent.body.checkOutTime, '18:00');
  assert.equal(sent.body.teaBreakStart, '11:00');
  assert.equal(sent.body.teaBreakEnd, '11:15');
  assert.equal(sent.body.lunchBreakStart, '13:00');
  assert.equal(sent.body.lunchBreakEnd, '13:30');
});

test('two custom-named breaks each get a box; a third is still not a clock-in or clock-out (A28)', async () => {
  const shifts = { shifts: [{ ...WORK_SHIFTS.shifts[0], breaks: [{ name: 'Meal' }, { name: 'Tea' }, { name: 'Prayer' }] }], defaultWorkShiftId: null };
  const p = await editBox([
    punch('IN', '09:00'), punch('OUT', '10:30', 'Meal'), punch('IN', '11:00', 'Meal'),
    punch('OUT', '15:00', 'Tea'), punch('IN', '15:10', 'Tea'), punch('OUT', '16:00', 'Prayer'), punch('IN', '16:10', 'Prayer')
  ], shifts);
  assert.deepEqual(boxes(p), { checkIn: '09:00', checkOut: '', teaStart: '10:30', teaEnd: '11:00', lunchStart: '15:00', lunchEnd: '15:10' });
});

// The server files the Tea box before the Lunch box, and a time not after the one before it moves
// to the next day. So the Tea box must hold the earlier break, whatever the break is called.
async function saveWithLaterCheckIn(p) {
  p.$('editAttCheckIn').value = '09:15';
  p.$('editAttReason').value = 'came late';
  await p.page.saveAttendanceEdit();
  return p.requests.find((r) => r.method === 'POST' && r.url === '/attendance/admin-edit-full').body;
}

test('"Lunch" before "Tea": the earlier break takes the Tea box, so the save keeps the day in order (A28)', async () => {
  const shifts = { shifts: [{ ...WORK_SHIFTS.shifts[0], breaks: [{ name: 'Lunch' }, { name: 'Tea' }] }], defaultWorkShiftId: null };
  const p = await editBox([
    punch('IN', '09:00'), punch('OUT', '13:00', 'Lunch'), punch('IN', '13:30', 'Lunch'),
    punch('OUT', '16:00', 'Tea'), punch('IN', '16:10', 'Tea'), punch('OUT', '18:00')
  ], shifts);
  assert.deepEqual(boxes(p), { checkIn: '09:00', checkOut: '18:00', teaStart: '13:00', teaEnd: '13:30', lunchStart: '16:00', lunchEnd: '16:10' });
  const sent = await saveWithLaterCheckIn(p);
  assert.ok(sent.teaBreakStart < sent.lunchBreakStart, `tea ${sent.teaBreakStart} before lunch ${sent.lunchBreakStart}`);
});

test('an old name with a later custom break: still in time order (A28)', async () => {
  const shifts = { shifts: [{ ...WORK_SHIFTS.shifts[0], breaks: [{ name: 'Lunch Break' }, { name: 'Evening Tea' }] }], defaultWorkShiftId: null };
  const p = await editBox([
    punch('IN', '09:00'), punch('OUT', '13:00', 'Lunch Break'), punch('IN', '13:30', 'Lunch Break'),
    punch('OUT', '16:00', 'Evening Tea'), punch('IN', '16:10', 'Evening Tea'), punch('OUT', '18:00')
  ], shifts);
  assert.deepEqual(boxes(p), { checkIn: '09:00', checkOut: '18:00', teaStart: '13:00', teaEnd: '13:30', lunchStart: '16:00', lunchEnd: '16:10' });
  const sent = await saveWithLaterCheckIn(p);
  assert.ok(sent.teaBreakStart < sent.lunchBreakStart, `tea ${sent.teaBreakStart} before lunch ${sent.lunchBreakStart}`);
});

test('the old names and other notes read as before', async () => {
  // "Lunch Break" (no work shift) keeps its box; a clock-in with an ordinary note stays a clock-in.
  const p = await editBox([punch('IN', '09:00', 'bus late'), punch('OUT', '13:00', 'Lunch Break'), punch('IN', '13:30', 'Lunch Break'), punch('OUT', '18:00')]);
  assert.deepEqual(boxes(p), { checkIn: '09:00', checkOut: '18:00', teaStart: '', teaEnd: '', lunchStart: '13:00', lunchEnd: '13:30' });
});

test('"Tea Break" later than "Lunch Break": each keeps its own box and the page sends them as shown (A28a)', async () => {
  // The page keeps these two names in their own boxes, so the server orders the breaks by time
  // (test/integration/admin-edit-break-order.int.test.js saves exactly this body on one day).
  const p = await editBox([
    punch('IN', '09:00'), punch('OUT', '13:00', 'Lunch Break'), punch('IN', '13:30', 'Lunch Break'),
    punch('OUT', '16:00', 'Tea Break'), punch('IN', '16:10', 'Tea Break'), punch('OUT', '18:00')
  ]);
  assert.deepEqual(boxes(p), { checkIn: '09:00', checkOut: '18:00', teaStart: '16:00', teaEnd: '16:10', lunchStart: '13:00', lunchEnd: '13:30' });
  const sent = await saveWithLaterCheckIn(p);
  assert.deepEqual(
    [sent.checkInTime, sent.teaBreakStart, sent.teaBreakEnd, sent.lunchBreakStart, sent.lunchBreakEnd, sent.checkOutTime],
    ['09:15', '16:00', '16:10', '13:00', '13:30', '18:00']
  );
});

'use strict';

// Admin Attendance, flexible offs on the screens (owner decisions 2026-12-30): the daily list
// shows a day not worked as "OFF (n of N)" while the person has offs left that month, and the
// monthly table says what is paid on top (off days and holidays worked).
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const person = (id, name) => ({ id, name, employeeId: 'E' + id, type: 'WORKER' });
const text = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('daily list: an off reads OFF with its number; an Absent mark on an off keeps the mark and says it counts as an off', async () => {
  const records = [
    { worker: person('1', 'Ravi'), status: null, effectiveStatus: null, isOff: true, offNumber: 1, offsAllowed: 4 },
    { worker: person('2', 'Kiran'), attendanceId: 'a2', status: 'ABSENT', effectiveStatus: 'ABSENT', isOff: true, offNumber: 2, offsAllowed: 4, markedBy: { name: 'Meena' } },
    { worker: person('3', 'Mohan'), status: null, effectiveStatus: 'ABSENT', isAutoAbsent: true }
  ];
  const p = openPage('admin-attendance.html', { answer: (req) => (req.url.startsWith('/attendance?date=') ? { body: { records } } : { body: {} }) });
  p.page.document.querySelector = () => ({ innerHTML: '' });
  await p.settle();
  p.$('dailyDate').value = '2026-09-02';
  await p.page.loadDaily();
  const rows = p.$('dailyBody').innerHTML.split('</tr>').map(text);
  assert.match(rows.find((r) => r.includes('Ravi')), /OFF \(1 of 4\)/);
  assert.match(rows.find((r) => r.includes('Kiran')), /ABSENT · counts as off \(2 of 4\)/);
  assert.match(rows.find((r) => r.includes('Mohan')), /ABSENT \(not marked\)/);
});

test('monthly table: work on an off or a holiday is named under the payable days', async () => {
  const w = (name, more) => ({ worker: person(name, name), calendarDays: 30, workingDays: 26, sundays: 4, paidHolidays: 0, present: 26, absent: 0, leave: 0, halfDay: 0, unmarked: 0, attendancePercent: 100, payableDays: 30, ...more });
  const report = {
    workers: [w('Ravi', {}), w('Asha', { present: 28, payableDays: 32, offDaysWorked: 2 }), w('Hitesh', { payableDays: 32, holidaysWorked: 1, offDaysWorked: 1 })],
    summary: { payableDaysTotal: 94 }, calendar: { holidays: [], offsCounted: true }
  };
  const p = openPage('admin-attendance.html', { answer: (req) => ({ body: req.url.startsWith('/attendance/report?') ? report : {} }) });
  p.page.document.querySelector = () => ({ innerHTML: '' });
  await p.settle();
  p.$('reportFrom').value = '2026-09-01';
  p.$('reportTo').value = '2026-09-30';
  await p.page.loadReport();
  const rows = p.$('reportBody').innerHTML.split('</tr>').map(text);
  assert.ok(!/incl\./.test(rows.find((r) => r.includes('Ravi'))));
  assert.match(rows.find((r) => r.includes('Asha')), /32 incl\. 2 off days worked/);
  assert.match(rows.find((r) => r.includes('Hitesh')), /32 incl\. 1 off day worked, 1 holiday worked/);
});

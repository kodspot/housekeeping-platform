'use strict';

// Supervisor Attendance (owner's main rule, 31 Dec 2026): the work shift selected for a person
// for a day decides. One choice at the top of the page is for everyone; one person is then
// changed on their own card. Someone's usual work shift is only the suggestion.
// Invented hospital: Early 6-14, Late 14-22, Two hours 8-10. Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const id = (n) => 'aaaaaaaa-0000-4000-8000-00000000000' + n;
const [ASHA, RAVI, NINA, OLA, UMA] = [1, 2, 3, 4, 5].map(id);
const DAY = '2026-09-17';
const SHIFTS = [
  { id: 'early', name: 'Early', startHour: 6, startMin: 0, endHour: 14, endMin: 0, graceMinutes: 10, isDefault: true },
  { id: 'late', name: 'Late', startHour: 14, startMin: 0, endHour: 22, endMin: 0, graceMinutes: 0 },
  { id: 'two', name: 'Two hours', startHour: 8, startMin: 0, endHour: 10, endMin: 0, graceMinutes: 10 }
];
const person = (wId, name, more = {}) => ({ worker: { id: wId, name, workShiftId: more.usual || null }, status: more.status || null, note: null, photoUrl: '/images/uploads/o/p.webp', workShift: more.saved ? { id: more.saved } : null, ...(more.row || {}) });

async function open(rows, { clockTimes = false, pick } = {}) {
  const p = openPage('supervisor-attendance.html', { answer: (req) => (req.url === '/attendance/bulk' ? { body: { success: true } } : req.url.startsWith('/attendance/work-shifts') ? { body: { shifts: SHIFTS, defaultWorkShiftId: 'early' } } : null) });
  await p.settle();
  p.page.App.confirmDialog = async () => true;
  const kept = new Map();
  p.page.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
  p.asked = [];
  p.page.startTimesDialog = async (list) => { p.asked.push(Array.from(list, (w) => [w.name, w.time])); return pick; };
  p.page.document.querySelector = (sel) => {
    const m = /^input\[name="att_([^"]+)"\]:checked$/.exec(sel);
    const st = m && p.page.getEffectiveStatusForWorker(p.page.getWorkerById(m[1]));
    return st && st !== 'OFF' ? { value: st } : null;
  };
  p.$('dateSelect').value = DAY;
  p.page.advancedMode = clockTimes;
  p.page.clockTimes = clockTimes;
  p.page.workers = rows;
  p.page.renderWorkers();
  p.save = async () => {
    p.requests.length = 0;
    await p.page.submitAttendance();
    const bulk = p.requests.find((r) => r.url === '/attendance/bulk');
    return bulk ? Object.fromEntries(Array.from(bulk.body.records, (r) => [r.workerId, r.startTime ? [r.workShiftId, r.startTime] : r.workShiftId])) : null;
  };
  return p;
}

test('nothing chosen: each person\'s usual work shift is saved, the hospital\'s default for people without one', async () => {
  const p = await open([person(ASHA, 'Asha', { usual: 'late' }), person(RAVI, 'Ravi')]);
  assert.match(p.$('shiftSelect').innerHTML, /^<option value="">Each person's usual work shift<\/option>/);
  assert.deepEqual(await p.save(), { [ASHA]: 'late', [RAVI]: 'early' });
});

test('one choice for everyone, then one person changed on her card', async () => {
  const p = await open([person(ASHA, 'Asha', { usual: 'late' }), person(RAVI, 'Ravi'), person(NINA, 'Nina', { usual: 'early' })]);
  p.page.onEveryoneShiftChange('two');
  assert.equal((p.$('workerList').innerHTML.match(/<option value="two" selected>/g) || []).length, 3, 'every card says it');
  assert.match(p.toasts.at(-1).msg, /^Two hours for 3 people\. Then press Save\./);
  p.page.onWorkerWorkShiftChange(NINA, 'late');
  assert.deepEqual(await p.save(), { [ASHA]: 'two', [RAVI]: 'two', [NINA]: 'late' });
});

test('people already saved change too; the admin\'s mark, and people who are away or off, are left alone', async () => {
  const p = await open([person(ASHA, 'Asha', { usual: 'late', status: 'PRESENT', saved: 'late' }), person(RAVI, 'Ravi', { status: 'PRESENT', saved: 'early', row: { adminLocked: true } }),
    person(NINA, 'Nina', { status: 'LEAVE', saved: 'early' }), person(OLA, 'Ola', { row: { offToday: true } }), person(UMA, 'Uma', { status: 'PRESENT', saved: 'two' })]);
  p.page.onEveryoneShiftChange('two');
  assert.match(p.$('changedCount').textContent, /^1 work shift change$/);
  assert.deepEqual(await p.save(), { [ASHA]: 'two' });
  p.page.workers = [person(ASHA, 'Asha', { usual: 'late', status: 'PRESENT', saved: 'two' })]; // read again after the Save
  p.page.onEveryoneShiftChange('');
  assert.equal(p.$('submitBar').style.display, 'none', 'back to the usual ones: saved marks stay as they are');
});

test('the choice is kept for the day, also after the page is opened again, and not for another day', async () => {
  const p = await open([person(ASHA, 'Asha')]);
  p.page.onEveryoneShiftChange('late');
  p.page.selectedTopWorkShiftId = '';
  p.page.restoreDayShift();
  assert.equal(p.$('shiftSelect').value, 'late');
  p.$('dateSelect').value = '2026-09-18';
  p.page.restoreDayShift();
  assert.equal(p.page.selectedTopWorkShiftId, '');
});

test('"When did they start?" suggests each person\'s own start', async () => {
  const p = await open([person(ASHA, 'Asha', { usual: 'late' }), person(RAVI, 'Ravi')], { clockTimes: true, pick: { [ASHA]: '14:05', [RAVI]: '06:00' } });
  const saved = await p.save();
  assert.deepEqual(p.asked, [[['Asha', '14:00'], ['Ravi', '06:00']]]);
  assert.deepEqual(saved, { [ASHA]: ['late', new Date(DAY + 'T14:05:00+05:30').toISOString()], [RAVI]: ['early', new Date(DAY + 'T06:00:00+05:30').toISOString()] });
});

test('the hours of an early clock-out and of a missing finish are the person\'s own', async () => {
  const p = await open([person(ASHA, 'Asha', { status: 'PRESENT', saved: 'two' }), person(RAVI, 'Ravi', { status: 'PRESENT', saved: 'late' })], { clockTimes: true });
  assert.equal(p.page.getShiftTiming(p.page.dayShiftIdOf(ASHA)).endHour, 10);
  assert.equal(p.page.getShiftTiming(p.page.dayShiftIdOf(RAVI)).endHour, 22);
  let list;
  p.page.finishTimesDialog = async (l) => { list = Array.from(l, (w) => [w.name, w.time]); return null; };
  const at = (t) => new Date(DAY + 'T' + t + ':00+05:30').toISOString();
  await p.page.enterFinishTimes([{ id: ASHA, name: 'Asha' }, { id: RAVI, name: 'Ravi' }], DAY, 'GENERAL', at('10:00'), {}, { [ASHA]: at('10:00'), [RAVI]: at('22:00') });
  assert.deepEqual(list, [['Asha', '10:00'], ['Ravi', '22:00']]);
});

test('people already saved are never left on another work shift without a word: one button moves them', async () => {
  const p = await open([person(ASHA, 'Asha', { status: 'PRESENT', saved: 'late' }), person(RAVI, 'Ravi', { status: 'PRESENT', saved: 'two' }), person(NINA, 'Nina'), person(OLA, 'Ola', { status: 'LEAVE', saved: 'late' })]);
  p.page.onEveryoneShiftChange('two');
  assert.equal(p.$('savedOnOther').innerHTML, '', 'the choice itself changes them');
  p.page.clearAll(); // the same after the page is opened again, and on another floor
  assert.match(p.$('savedOnOther').innerHTML, /^1 person is saved on another work shift\. .*Use Two hours for this person too/);
  p.page.onWorkerWorkShiftChange(NINA, 'late');
  p.page.moveSavedToEveryones();
  assert.equal(p.$('savedOnOther').innerHTML, '');
  assert.deepEqual(await p.save(), { [ASHA]: 'two', [NINA]: 'late' }, 'a person changed on the card stays');
});

test('after a Save the rows from before it are gone; back to the usual ones does not promise a change', async () => {
  const p = await open([person(ASHA, 'Asha')]);
  await p.save();
  assert.equal(p.page.workers.length, 0);
  p.toasts.length = 0;
  p.page.onEveryoneShiftChange('late');
  assert.equal(p.toasts.length, 0, 'nothing is said about people of an old list');
  p.page.workers = [person(ASHA, 'Asha', { status: 'PRESENT', saved: 'late' })];
  p.page.onEveryoneShiftChange('');
  assert.match(p.toasts.at(-1).msg, /People already saved keep theirs/);
});

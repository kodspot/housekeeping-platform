'use strict';

// Work Shifts page (admin-work-shifts.html), run in node with test/page-sandbox.js.
// A16: a grace time of 0 minutes was saved as 10: "parseInt(value) || 10" took 0 for an empty
// box. 0 is a real choice (no grace): the box allows 0-60, the server stores 0-60 and
// attendance-calc.js reads it with "?? 10". Only an empty box keeps the default 10.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const SHIFT = '5a1d0c2e-0000-4000-8000-000000000001';

function workShiftsPage(answers = {}) {
  return openPage('admin-work-shifts.html', {
    answer: (req) => answers[`${req.method} ${req.url}`]
      || (req.url === '/work-shifts' && req.method === 'GET' ? { body: { shifts: [], defaultWorkShiftId: null } } : { body: {} })
  });
}

// "+ Add Shift" with the times filled in, grace as typed.
async function addForm(grace) {
  const p = workShiftsPage();
  await p.settle();
  p.page.openAdd();
  p.$('sName').value = 'Strict 9-5';
  p.$('sStart').value = '09:00';
  p.$('sEnd').value = '17:00';
  p.$('sGrace').value = grace;
  return p;
}

// Presses Save; returns the request it sent.
async function pressSave(p) {
  await p.$('shiftForm').listeners.submit[0]({ preventDefault() {} });
  return p.requests.filter((r) => r.method !== 'GET').pop();
}

test('a new shift with 0 grace minutes is saved with 0 (A16)', async () => {
  const sent = await pressSave(await addForm('0'));
  assert.equal(`${sent.method} ${sent.url}`, 'POST /work-shifts');
  assert.equal(sent.body.graceMinutes, 0);
});

test('editing a 0-grace shift (only its name) keeps 0 (A16)', async () => {
  const p = workShiftsPage({
    [`GET /work-shifts/${SHIFT}`]: { body: { id: SHIFT, name: 'Strict 9-5', startHour: 9, startMin: 0, endHour: 17, endMin: 0, graceMinutes: 0, breaks: [], autoDeductBreaks: true, isActive: true } }
  });
  await p.settle();
  await p.page.openEdit(SHIFT);
  assert.equal(p.$('sGrace').value, '0', 'the form shows 0');
  p.$('sName').value = 'Strict 9 to 5';
  const sent = await pressSave(p);
  assert.equal(`${sent.method} ${sent.url}`, `PATCH /work-shifts/${SHIFT}`);
  assert.equal(sent.body.graceMinutes, 0);
});

test('an empty grace box still saves the default 10; other values as typed', async () => {
  for (const [typed, saved] of [['', 10], ['5', 5], ['60', 60]]) {
    const sent = await pressSave(await addForm(typed));
    assert.equal(sent.body.graceMinutes, saved, `typed "${typed}"`);
  }
});

// A14: Work Shifts -> Assign Workers saved only the ticked workers: unticking one did nothing,
// and unticking everyone sent an empty list, which the server refuses. The dialog must save
// exactly the ticked set: ticked -> on this shift, unticked -> off it.
const ASHA = 'aaaaaaaa-0000-4000-8000-000000000001';
const RAVI = 'aaaaaaaa-0000-4000-8000-000000000002';
const MEENA = 'aaaaaaaa-0000-4000-8000-000000000003';
const SUP = 'aaaaaaaa-0000-4000-8000-000000000004'; // a supervisor's own worker: on the shift, never listed
const NIGHT = '5a1d0c2e-0000-4000-8000-000000000002'; // a shift whose details fail to load

// Day shift has Asha, Ravi and a supervisor's own worker (GET /workers lists only type WORKER).
async function assignDialog() {
  const p = openPage('admin-work-shifts.html', {
    answer: (req) => {
      if (req.method === 'GET' && req.url === '/work-shifts') return { body: { shifts: [], defaultWorkShiftId: null } };
      if (req.url === `/work-shifts/${NIGHT}`) return null;
      if (req.method === 'GET' && req.url === `/work-shifts/${SHIFT}`) {
        return { body: { id: SHIFT, name: 'Day', workers: [{ id: ASHA, name: 'Asha' }, { id: RAVI, name: 'Ravi' }, { id: SUP, name: 'Sup Worker' }] } };
      }
      if (req.method === 'GET' && req.url.startsWith('/workers?')) {
        return { body: { workers: [
          { id: ASHA, name: 'Asha', employeeId: 'E1', workShift: { id: SHIFT, name: 'Day' } },
          { id: MEENA, name: 'Meena', employeeId: 'E3', workShift: null },
          { id: RAVI, name: 'Ravi', employeeId: 'E2', workShift: { id: SHIFT, name: 'Day' } }
        ] } };
      }
      // Both routes refuse an empty list (workerIds: z.array(...).min(1)).
      if (req.body && Array.isArray(req.body.workerIds) && !req.body.workerIds.length) return { status: 400, body: { error: 'Validation failed' } };
      return { body: { success: true } };
    }
  });
  await p.settle();
  await p.page.openAssign(SHIFT, 'Day');
  return p;
}

const box = (p, id) => p.$('assignList').querySelectorAll('input[type=checkbox]').find((c) => c.value === id);
const posted = (p) => p.requests.filter((r) => r.method === 'POST').map((r) => `${r.url} ${[...r.body.workerIds].sort().join(',')}`);
const errors = (p) => p.toasts.filter((t) => t.type === 'error').map((t) => t.msg);

test('Assign Workers: unticking a worker takes them off the shift (A14)', async () => {
  const p = await assignDialog();
  assert.equal(box(p, ASHA).checked, true, 'Asha starts ticked');
  p.tap(box(p, ASHA));
  await p.page.saveAssignments();
  assert.deepEqual(posted(p), [`/work-shifts/unassign ${ASHA}`]);
  assert.deepEqual(errors(p), []);
});

test('Assign Workers: unticking everyone takes them all off, without an error (A14)', async () => {
  const p = await assignDialog();
  p.tap(box(p, ASHA));
  p.tap(box(p, RAVI));
  await p.page.saveAssignments();
  assert.deepEqual(errors(p), []);
  assert.deepEqual(posted(p), [`/work-shifts/unassign ${[ASHA, RAVI].sort().join(',')}`], 'the supervisor\'s own worker, not listed, stays');
});

test('Assign Workers: a search unticks no one, so Save only changes what was tapped (A14)', async () => {
  const p = await assignDialog();
  p.tap(box(p, MEENA));
  p.$('assignSearch').value = 'asha';
  p.page.filterAssignList();
  p.$('assignSearch').value = '';
  p.page.filterAssignList();
  assert.deepEqual([ASHA, RAVI, MEENA].map((id) => box(p, id).checked), [true, true, true], 'ticks kept through the search');
  await p.page.saveAssignments();
  assert.deepEqual(posted(p), [`/work-shifts/${SHIFT}/assign ${MEENA}`]);
});

test('Assign Workers: ticks left in one shift\'s dialog never reach another shift', async () => {
  const p = await assignDialog();
  p.tap(box(p, MEENA)); // then Cancel
  await p.page.openAssign(NIGHT, 'Night'); // no network: "Failed to load data"
  await p.page.saveAssignments();
  assert.deepEqual(posted(p), []);
});

// W18 (owner 2026-12-30): the form asks one plain question, "Tea and lunch breaks are: part of
// the paid day / unpaid", in place of the "Auto-deduct breaks" tick and the "Manual breaks" label.
// The stored field is the same (autoDeductBreaks: true = unpaid).
test('a new work shift starts with breaks as part of the paid day; "unpaid" is saved when chosen', async () => {
  const p = await addForm('10');
  assert.equal(p.$('sBreaks').value, 'paid');
  assert.equal((await pressSave(p)).body.autoDeductBreaks, false);

  const q = await addForm('10');
  q.$('sBreaks').value = 'unpaid';
  assert.equal((await pressSave(q)).body.autoDeductBreaks, true);
});

test('editing keeps the work shift\'s own break choice', async () => {
  for (const [stored, shown] of [[true, 'unpaid'], [false, 'paid']]) {
    const p = workShiftsPage({
      [`GET /work-shifts/${SHIFT}`]: { body: { id: SHIFT, name: 'Day 9-5', startHour: 9, startMin: 0, endHour: 17, endMin: 0, graceMinutes: 10, breaks: [], autoDeductBreaks: stored, isActive: true } }
    });
    await p.settle();
    await p.page.openEdit(SHIFT);
    assert.equal(p.$('sBreaks').value, shown);
    assert.equal((await pressSave(p)).body.autoDeductBreaks, stored);
  }
});

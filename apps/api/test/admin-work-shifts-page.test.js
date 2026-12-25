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

'use strict';

// Supervisor Attendance, Punch OUT (owner decision 2026-12-30, W16).
// A clock-out never changes the day's mark. When someone marked Present leaves with short
// hours, the server says so (markSuggestion) and the supervisor is asked on the spot:
// keep Present, or Half day. Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const RAVI = 'aaaaaaaa-0000-4000-8000-000000000002';
const SHORT = { attendanceId: 'att-1', status: 'HALF_DAY', halfDayType: 'FIRST_HALF', workedMins: 240, expectedMins: 480 };

async function punchOut({ suggestion, pick }) {
  const p = openPage('supervisor-attendance.html', {
    answer: (req) => {
      if (req.url === '/time-punch' && req.method === 'POST') return { body: { success: true, punch: { id: 'p1' }, attendance: { id: 'att-1' }, markSuggestion: suggestion } };
      if (req.url === '/attendance/att-1' && req.method === 'PATCH') return { body: { id: 'att-1', status: 'HALF_DAY' } };
      return null;
    }
  });
  await p.settle();
  const asked = [];
  p.page.App.confirmDialog = async () => true;
  p.page.chooseDialog = async (msg, choices) => { asked.push({ msg, choices }); return pick; };
  p.$('dateSelect').value = '2026-09-17';
  p.page.workers = [{ worker: { id: RAVI, name: 'Ravi' }, status: 'PRESENT' }];
  p.requests.length = 0;
  await p.page.punchWorker(RAVI, 'OUT');
  await p.settle();
  return { asked, toasts: p.toasts.map((t) => t.msg), patch: p.requests.find((r) => r.method === 'PATCH') };
}

test('short hours at clock-out: the supervisor is asked, and Half day is saved with its half and a reason', async () => {
  const r = await punchOut({ suggestion: SHORT, pick: 'FIRST_HALF' });
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0].msg, /^Ravi worked 4 h 0 min of 8 h 0 min and is marked Present\./);
  assert.deepEqual(Array.from(r.asked[0].choices, (c) => [c.label, !!c.primary]), [
    ['Half day · 1st Half', true], ['Half day · 2nd Half', false], ['Keep Present', false]
  ]);
  assert.equal(r.patch.url, '/attendance/att-1');
  assert.deepEqual(r.patch.body, { status: 'HALF_DAY', halfDayType: 'FIRST_HALF', editReason: 'Short hours at clock-out: 4 h 0 min worked' });
  assert.ok(r.toasts.includes('Ravi marked Half day'));
});

test('"Keep Present" or closing the question changes nothing', async () => {
  for (const pick of ['KEEP', null]) {
    const r = await punchOut({ suggestion: SHORT, pick });
    assert.equal(r.asked.length, 1);
    assert.equal(r.patch, undefined);
  }
});

test('a full day asks nothing', async () => {
  const r = await punchOut({ suggestion: null, pick: 'FIRST_HALF' });
  assert.equal(r.asked.length, 0);
  assert.equal(r.patch, undefined);
  assert.ok(r.toasts.includes('Punched OUT'));
});

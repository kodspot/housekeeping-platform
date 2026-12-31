'use strict';

// Admin Attendance, daily table, "Last Out" (owner decisions 2026-12-30; W6).
// A clock-in with no clock-out reads "At work" while the day can still be running and "Not
// recorded" afterwards; an assumed finish shows the work shift's end with "(assumed)".
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const at = (hhmm) => new Date(`2026-09-17T${hhmm}:00+05:30`);
const text = (html) => String(html).replace(/<[^>]+>/g, '');

test('the Last Out cell says what is known about the finish', async () => {
  const p = openPage('admin-attendance.html', { answer: () => ({ body: {} }) });
  p.page.document.querySelector = () => ({ innerHTML: '' }); // the daily table's header row
  await p.settle();
  const label = (row, nowHHMM, day = 17) => text(p.page.finishLabel(row, '5:00 pm', new Date(`2026-09-${day}T${nowHHMM}:00+05:30`).getTime()));
  const clockedIn = { firstIn: at('09:00').toISOString(), lastOut: null, finishAssumed: false };
  const assumed = { firstIn: at('09:00').toISOString(), lastOut: at('17:00').toISOString(), finishAssumed: true };
  const clockedOut = { firstIn: at('09:00').toISOString(), lastOut: at('17:00').toISOString(), finishAssumed: false };

  assert.equal(label(clockedIn, '11:00'), 'At work');
  assert.equal(label(clockedIn, '10:00', 18), 'Not recorded', 'the next morning');
  assert.equal(label(assumed, '19:30'), 'At work', 'a team working late is not shown as finished');
  assert.equal(label(assumed, '10:00', 18), '5:00 pm (assumed)');
  assert.equal(label(clockedOut, '10:00', 18), '5:00 pm');
  assert.equal(label({ firstIn: null, lastOut: null }, '11:00'), '5:00 pm', 'no clock times: the cell as before');
});

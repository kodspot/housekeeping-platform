'use strict';

// W18 (owner 2026-12-30): when a hospital's breaks are part of the paid day, nothing is
// measured or cut, so the supervisor's Attendance page shows no Break buttons.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

test('breaks part of the paid day: no break buttons; unpaid breaks: the hospital\'s own breaks, as before', async () => {
  const p = openPage('supervisor-attendance.html');
  await p.settle();
  p.page.breakConfig = [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }];
  p.page.breaksPaid = false;
  assert.deepEqual(Array.from(p.page.getBreakTypes(), (t) => t.name), ['Lunch']);
  p.page.breaksPaid = true;
  assert.equal(p.page.getBreakTypes().length, 0);
});

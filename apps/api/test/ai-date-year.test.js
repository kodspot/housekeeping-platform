'use strict';

// Bug I6: "Dec 28" asked in January looked at next December (no records yet), because a
// date without a year always took the current year. It must mean the most recent such day:
// today or before, never a day still ahead. Days are India days (IST midnight).

const { test, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const { extractDate } = require('../src/routes/ai').dataForTests;

const istMidnight = (ymd) => new Date(`${ymd}T00:00:00+05:30`).toISOString();
const asked = (message) => extractDate(message)?.toISOString();

afterEach(() => mock.timers.reset());

test('in January, "Dec 28" is last December', () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-10T04:30:00Z') }); // Sun 10 Jan 2027, 10:00 India time
  assert.equal(asked('What was the status on Dec 28?'), istMidnight('2026-12-28'));
  assert.equal(asked('summary for 28th december'), istMidnight('2026-12-28'));
  assert.equal(asked('summary for jan 11'), istMidnight('2026-01-11'), 'tomorrow has not happened this year yet');
  // Unchanged: earlier this year, today, and a date written with its year.
  assert.equal(asked('summary for jan 5'), istMidnight('2027-01-05'));
  assert.equal(asked('summary for jan 10'), istMidnight('2027-01-10'));
  assert.equal(asked('summary for 2027-12-28'), istMidnight('2027-12-28'));
});

test('just after midnight India time on 1 January, "Dec 31" is the day before, "Jan 1" is today', () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-31T19:00:00Z') }); // 1 Jan 2027, 00:30 India time
  assert.equal(asked('status on dec 31'), istMidnight('2026-12-31'));
  assert.equal(asked('status on jan 1'), istMidnight('2027-01-01'));
});

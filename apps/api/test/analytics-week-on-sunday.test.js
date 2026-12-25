'use strict';

// BUGS.md R3: on Sundays, "This Week" on the Analytics page showed only errors. getDay() is 0
// on Sunday, so getWeekStart() gave TOMORROW's Monday: the page asked for /analytics/report
// with from after to, the server refused it (400 "from date must be before or equal to to
// date") and every section said "No data". The server's refusal is right; the page's date
// helper was wrong.
//
// The page's own period helpers run here in node, with the browser clock set to chosen days
// (local time, so the result is the same in any TZ).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin-analytics.html'), 'utf8');
const HELPERS = PAGE.slice(PAGE.indexOf('// ── Period helpers'), PAGE.indexOf('var currentPeriod'));

function periodsAt(localTime) {
  const RealDate = Date;
  const now = new RealDate(localTime).getTime();
  class FixedDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(now); else super(...args); }
    static now() { return now; }
  }
  const sandbox = { Date: FixedDate };
  vm.createContext(sandbox);
  vm.runInContext(HELPERS, sandbox, { filename: 'admin-analytics.html' });
  return sandbox.periods;
}

test('"This Week" runs from this Monday to today, Sundays included', () => {
  for (const [now, monday] of [
    ['2026-12-21T09:00:00', '2026-12-21'], // Monday
    ['2026-12-26T23:55:00', '2026-12-21'], // Saturday night
    ['2026-12-27T00:05:00', '2026-12-21'], // Sunday, just after midnight
    ['2026-12-27T23:55:00', '2026-12-21'], // Sunday, just before midnight
    ['2026-11-01T10:00:00', '2026-10-26'], // Sunday; the week began last month
    ['2027-01-03T10:00:00', '2026-12-28'] // Sunday; the week began last year
  ]) {
    assert.deepEqual([...periodsAt(now).week()], [monday, now.slice(0, 10)], now); // copied: the page's array is from another realm
  }
});

test('every period button asks for from <= to on every day of the week', () => {
  for (let day = 21; day <= 27; day++) {
    for (const [name, range] of Object.entries(periodsAt(`2026-12-${day}T12:00:00`))) {
      const [from, to] = range();
      assert.ok(from <= to, `${name} on 2026-12-${day}: ${from} > ${to}`);
    }
  }
});

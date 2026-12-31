'use strict';

// M55: the audit log server reads from/to as India days, so the page's quick buttons
// (Today, Last 7 days, Last 30 days) must send India dates too. Between 00:00 and 05:30
// India time the UTC date is still yesterday, and "Today" would leave out that night.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./page-script');

function at(iso) {
  const now = Date.parse(iso);
  const { page, el } = loadPage('admin-audit-logs.html');
  page.Date = class extends Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const pick = (range) => {
    page.setDateRange(range);
    return [el('filterFrom').value, el('filterTo').value];
  };
  return pick;
}

test('02:00 India time on 18 Sep: the quick buttons use 18 Sep', () => {
  const pick = at('2026-09-17T20:30:00Z');
  assert.deepEqual(pick('today'), ['2026-09-18', '2026-09-18']);
  assert.deepEqual(pick('7d'), ['2026-09-11', '2026-09-18']);
  assert.deepEqual(pick('30d'), ['2026-08-19', '2026-09-18']);
  assert.deepEqual(pick('all'), ['', '']);
});

test('23:30 India time on 17 Sep: the quick buttons use 17 Sep', () => {
  const pick = at('2026-09-17T18:00:00Z');
  assert.deepEqual(pick('today'), ['2026-09-17', '2026-09-17']);
  assert.deepEqual(pick('7d'), ['2026-09-10', '2026-09-17']);
});

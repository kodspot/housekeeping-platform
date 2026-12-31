'use strict';

// BUGS.md R6: the Evening round was left out of the analytics "Round Completion Rates"
// answer, and its bars had no colour on the dashboard and analytics pages (so they were
// invisible). Every round a hospital can use must be answered and drawn.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const ROUNDS = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];

test('the analytics report answers the completion rate of all five rounds', () => {
  const src = read('src/routes/analytics.js');
  const block = src.slice(src.indexOf('shiftCompletion: {'), src.indexOf('trend,', src.indexOf('shiftCompletion: {')));
  assert.deepEqual(ROUNDS.filter((r) => !new RegExp(`\\b${r}: `).test(block)), []);
});

test('every round has a bar colour on the dashboard and analytics pages', () => {
  const missing = [];
  const need = (file, selector) => { if (!read(file).includes(selector)) missing.push(`${file}: ${selector}`); };
  for (const r of ROUNDS.map((x) => x.toLowerCase())) {
    need('public/admin-dashboard.html', `.sp-fill.sp-${r}{`);
    need('public/admin-analytics.html', `.shift-bar-fill.${r}{`);
    need('public/admin-analytics.html', `.sc-card.sc-${r}::before{`);
    need('public/admin-analytics.html', `.st-bar.st-${r}{`);
  }
  assert.deepEqual(missing, []);
});

// With "only started rounds count" (bug R2) there is nothing to measure before the first
// round of the day starts. The pages must say that, not "No schedules set".
test('before the first round starts the pages say so, and do not claim there are no schedules', () => {
  assert.match(read('public/admin-dashboard.html'), /scheduledLocations > 0 \? 'No round has started yet today' : 'No schedules set'/);
  assert.match(read('public/admin-analytics.html'), /scheduledLocations > 0 \? 'No round has started yet' : 'No schedules'/);
});

'use strict';

// The audit log screen turns action codes into readable names (admin-audit-logs.html,
// formatAction). BUGS.md A24/A25: a supervisor's work-shift change was listed under a name
// the server never writes, and floor roster actions had no name at all, so admins saw raw
// codes such as "duty_roster_workers_updated". Every such action the server writes must
// have a label.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin-audit-logs.html'), 'utf8');
const labelled = new Set([...page.matchAll(/^\s+([a-z_]+):\s*'[^']+',?$/gm)].map((m) => m[1]));
const written = (file) => [...fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', file), 'utf8')
  .matchAll(/action:\s*'([a-z_]+)'/g)].map((m) => m[1]);

test('every floor roster action has a readable name (A25)', () => {
  const actions = [...new Set(written('duty-roster.js'))];
  assert.ok(actions.length >= 5, 'found the roster actions');
  assert.deepEqual(actions.filter((a) => !labelled.has(a)), []);
});

test('every vacant-room action has a readable name', () => {
  const actions = [...new Set(written('room-vacancies.js'))];
  assert.ok(actions.length >= 5, 'found the vacancy actions');
  assert.deepEqual(actions.filter((a) => !labelled.has(a)), []);
});

test('a supervisor\'s work-shift change has a readable name (A24)', () => {
  assert.ok(written('attendance.js').includes('worker_work_shift_updated_by_supervisor'));
  assert.ok(labelled.has('worker_work_shift_updated_by_supervisor'));
});

test('adding and removing a holiday has a readable name (it changes payable days)', () => {
  const actions = [...new Set(written('holidays.js'))];
  assert.deepEqual(actions.sort(), ['holiday_added', 'holiday_removed', 'holidays_added']);
  assert.deepEqual(actions.filter((a) => !labelled.has(a)), []);
});

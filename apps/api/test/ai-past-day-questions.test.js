'use strict';

// Bug I4: questions naming another day ("How many rooms were cleaned yesterday?", "What was
// the status on Monday?") were answered with today's figures, because the answers that only
// know today (summary, pending rooms, late, rounds, room board) are matched before the date
// questions. "Attendance for yesterday" looked for a worker named "yesterday" and answered
// "I couldn't find a worker or supervisor named yesterday".
// Clock pinned in India time (Thursday 17 Dec 2026); Prisma stubbed.

const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

// The hospital has one worker, Meena, and no records; every other database call fails
// (the AI answers treat a failed call as "no data").
const tables = {
  worker: { findMany: async () => [{ id: 'w-meena', name: 'Meena' }] },
  user: { findMany: async () => [] },
  cleaningRecord: { findMany: async () => [], count: async () => 0 }
};
const failing = () => new Proxy(() => {}, { get: () => failing(), apply: () => Promise.reject(new Error('stub: no database')) });
const fakePrisma = new Proxy({}, { get: (_, model) => tables[model] || failing() });
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const { classifyQuery, sqlPersonInfo } = require('../src/routes/ai').dataForTests;

const NOON_IST = Date.parse('2026-12-17T06:30:00Z'); // Thu 17 Dec 2026, 12:00 India time
const JUST_AFTER_MIDNIGHT_IST = Date.parse('2026-12-16T18:45:00Z'); // Thu 17 Dec, 00:15 India time (UTC still 16 Dec)

before(() => mock.timers.enable({ apis: ['Date'], now: NOON_IST }));
after(() => mock.timers.reset());

test('a question naming yesterday, a weekday or a date gets that day\'s summary, not today\'s figures', () => {
  for (const q of [
    'How many rooms were cleaned yesterday?',
    "Show yesterday's summary",
    'What was the status on Monday?',
    "Show me Monday's progress",
    'Show late submissions yesterday',
    'Which rooms were pending yesterday?',
    'Room board on Tuesday',
    'Morning shift status yesterday',
    'Give me the status for Dec 15'
  ]) {
    assert.equal(classifyQuery(q), 'date-summary', q);
  }
});

test('questions about today and the other questions are routed as before', () => {
  for (const [q, handler] of [
    ["How's today's cleaning progress?", 'dashboard'],
    ['Give me a daily summary', 'dashboard'],
    ['Compare today and yesterday progress', 'dashboard'],
    ['Compare todays and yesterday progress', 'dashboard'], // "todays" without the apostrophe, as typed on phones
    ['Give me the status for Dec 17', 'dashboard'], // today's date
    ['Which rooms are still pending?', 'overdue'],
    ['Show me late submissions today', 'late'],
    ['Attendance rate this week', 'attendance'],
    ['What happened yesterday?', 'date-summary'],
    ['Who are the best performers?', 'workers'],
    ['Give me details of Meena', 'person-info'],
    ['Attendance of Meena', 'person-info'],
    ['Room 101 status', 'room-info']
  ]) {
    assert.equal(classifyQuery(q), handler, q);
  }
});

test('just after midnight India time, "yesterday" is the India yesterday, not today', () => {
  mock.timers.setTime(JUST_AFTER_MIDNIGHT_IST);
  try {
    assert.equal(classifyQuery('How many rooms were cleaned yesterday?'), 'date-summary');
    assert.equal(classifyQuery('Give me the status for Dec 16'), 'date-summary', '16 Dec is yesterday in India');
    assert.equal(classifyQuery('Give me the status for Dec 17'), 'dashboard', '17 Dec is already today in India');
    assert.equal(classifyQuery('How many rooms were cleaned today?'), 'dashboard');
  } finally {
    mock.timers.setTime(NOON_IST);
  }
});

test('"attendance for yesterday" answers for yesterday instead of "worker not found"', async () => {
  const answer = await sqlPersonInfo('org-1', 'attendance for yesterday');
  assert.doesNotMatch(answer, /couldn't find a worker/);
  assert.match(answer, /Summary for Wednesday.*16 December.*2026/);
});

test('a question about a person who exists still answers about that person', async () => {
  assert.match(await sqlPersonInfo('org-1', 'attendance of Meena yesterday'), /Worker: Meena/);
  assert.match(await sqlPersonInfo('org-1', 'details of Suresh'), /couldn't find a worker or supervisor named \*\*"Suresh"\*\*/);
});

test('a name that is not found is still reported when a day is named', async () => {
  for (const q of ['attendance of Suresh yesterday', 'attendance of Sursh on monday', 'Suresh attendance for yesterday']) {
    assert.equal(classifyQuery(q), 'person-info', q);
    assert.match(await sqlPersonInfo('org-1', q), /couldn't find a worker or supervisor named \*\*"Sure?sh/, q);
  }
});

test('the day-only attendance question in other words also gets that day\'s summary', async () => {
  for (const [q, day] of [
    ['What was the attendance for yesterday?', /Summary for Wednesday.*16 December/],
    ['Please show attendance for the day before yesterday', /Summary for Tuesday.*15 December/],
    ['attendance for last Monday', /Summary for Monday.*14 December/],
    ['attendance for 15th December', /Summary for Tuesday.*15 December/]
  ]) {
    assert.equal(classifyQuery(q), 'person-info', q);
    assert.match(await sqlPersonInfo('org-1', q), day, q);
  }
});

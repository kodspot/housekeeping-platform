'use strict';

// Bug I9: AI questions still routed wrongly after I4.
// (a) Naming today's own date ("status on Dec 25" asked on 25 Dec) went to the other-day
//     summary, which covers other days only, so no instant answer came.
// (b) The suggestion chip "Show attendance summary this week" went to today's operations
//     summary, which has no attendance.
// (c) "attendance of workers yesterday" answered "I couldn't find a worker or supervisor
//     named workers": the words workers/supervisors are not names.
// Every question that already worked keeps its route (CLAUDE.md rule 11).
// Clock pinned in India time (Friday 25 Dec 2026); Prisma stubbed.

const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

// One worker, Meena, no records; every other database call fails (treated as "no data").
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

const NOON_IST = Date.parse('2026-12-25T06:30:00Z'); // Fri 25 Dec 2026, 12:00 India time
const JUST_AFTER_MIDNIGHT_IST = Date.parse('2026-12-24T18:45:00Z'); // Fri 25 Dec, 00:15 India time (UTC still 24 Dec)
const JUST_BEFORE_MIDNIGHT_IST = Date.parse('2026-12-25T18:25:00Z'); // Fri 25 Dec, 23:55 India time

before(() => mock.timers.enable({ apis: ['Date'], now: NOON_IST }));
after(() => mock.timers.reset());

test('(a) naming today\'s own date gets today\'s summary', () => {
  for (const q of ['status on Dec 25', 'Summary for 25th December', 'What happened on 2026-12-25?']) {
    assert.equal(classifyQuery(q), 'dashboard', q);
  }
  assert.equal(classifyQuery('Status on Dec 24'), 'date-summary', 'yesterday\'s date still gets that day');
});

test('(a) just after and just before midnight India time, today is the India day', () => {
  try {
    mock.timers.setTime(JUST_AFTER_MIDNIGHT_IST);
    assert.equal(classifyQuery('status on Dec 25'), 'dashboard');
    assert.equal(classifyQuery('status on Dec 24'), 'date-summary');
    mock.timers.setTime(JUST_BEFORE_MIDNIGHT_IST);
    assert.equal(classifyQuery('status on Dec 25'), 'dashboard');
    assert.equal(classifyQuery('status on Dec 24'), 'date-summary');
  } finally {
    mock.timers.setTime(NOON_IST);
  }
});

test('(b) the attendance suggestion chip gets the attendance answer', () => {
  for (const q of ['Show attendance summary this week', 'Show attendance summary', 'Give attendance status', 'show status of attendance this week']) {
    assert.equal(classifyQuery(q), 'attendance', q);
  }
});

test('(c) "workers" and "supervisors" are not names: the day\'s summary comes', async () => {
  for (const [q, day] of [
    ['attendance of workers yesterday', /Summary for Thursday.*24 December.*2026/],
    ['attendance of supervisors on Monday', /Summary for Monday.*21 December.*2026/],
    ['attendance of employees yesterday', /Summary for Thursday.*24 December/]
  ]) {
    assert.equal(classifyQuery(q), 'person-info', q);
    const md = await sqlPersonInfo('org-1', q);
    assert.doesNotMatch(md, /couldn't find/, q);
    assert.match(md, day, q);
  }
  assert.match(await sqlPersonInfo('org-1', 'attendance of Meena yesterday'), /Worker: Meena/);
  assert.match(await sqlPersonInfo('org-1', 'attendance of Suresh yesterday'), /couldn't find a worker or supervisor named \*\*"Suresh/);
});

test('every question that worked keeps its route', () => {
  for (const [q, handler] of [
    ["How's today's cleaning progress?", 'dashboard'],
    ['Which rooms are still pending?', 'overdue'],
    ['What are the open tickets?', 'tickets'],
    ['Show me late submissions today', 'late'],
    ['Give me a daily summary', 'dashboard'],
    ['What happened yesterday?', 'date-summary'],
    ['Any recommendations to improve?', null],
    ["Show today's attendance summary", 'dashboard'],
    ['Show attendance summary for yesterday', 'date-summary'],
    ['attendance summary yesterday', 'attendance'],
    ['Attendance rate this week', 'attendance'],
    ['What is the attendance rate?', 'attendance'],
    ['Show attendance', 'attendance'],
    ['attendance', 'attendance'],
    ['Attendance trend', 'attendance'],
    ['Who was absent today?', 'attendance'],
    ['How many workers are absent today?', 'attendance'],
    ['on 2026-12-24', 'date-summary'],
    ['Give me the status for Dec 25', 'dashboard'],
    ["Meena's work on Dec 25", 'date-summary'], // a person on today's date: the dashboard has no names
    ['Was Meena on duty on 25 December', 'date-summary'],
    ['Who cleaned on Dec 24', 'date-summary'],
    // Asked on 25 Dec: names and attendance are not in today's summary, so these keep their route
    ['Who cleaned on Dec 25', 'date-summary'],
    ['Did Meena work on Dec 25', 'date-summary'],
    ['Who was present on 25 December', 'date-summary'],
    ['Who worked on Dec 25', 'date-summary'],
    ['Who is active', 'date-summary'],
    ['Who worked yesterday', 'date-summary'],
    ['attendance of Meena', 'person-info'],
    ['attendance for yesterday', 'person-info'],
    ['Show supervisor performance', 'supervisors'],
    ['List all workers', 'workers'],
    ['List all supervisors', 'supervisors'],
    ['Room 101 status', 'room-info'],
    ['Show room status board', 'dashboard'],
    ['Which rooms were pending yesterday?', 'date-summary'],
    ['Monday status', 'date-summary'],
    ['Morning shift status', 'shift'],
    ['Show shift breakdown', 'shift'],
    ['Problem locations', 'problem-locations'],
    ['How many rooms cleaned today?', 'dashboard'],
    ['Completion rate', 'dashboard'],
    ['Any updates?', 'dashboard'],
    ['hi', 'greeting'],
    ['thanks', 'greeting'],
    ['Give me details of Meena', 'person-info'],
    ['Tell me about Room 5', 'room-info'],
    ['What is the status today', 'dashboard'],
    ['weekly attendance summary', 'attendance']
  ]) {
    assert.equal(classifyQuery(q), handler, q);
  }
});

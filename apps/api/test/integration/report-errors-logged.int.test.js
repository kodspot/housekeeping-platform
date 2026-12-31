'use strict';

// R17: the organisation report's data (gatherReportData: ticket groups, attendance, round
// progress, overdue, problem locations) and the employee day-by-day data (employee-days.js:
// leave, leave balances, cleaning count, attendance places, audit) turned a failed query into
// an empty or partial section with nothing logged (CLAUDE.md rule 9). The sections still
// degrade the same way, but the real error is now logged. When nothing fails, nothing is
// logged and the answers are the same as before.
// Scenario: in September a room has a cleaning, a complaint and a schedule; Asha is marked
// present at a floor on the 1st and has a leave balance. Each query is made to fail once.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, gatherReportData, resolveEmployee, buildEmployeeDays, orgId, asha;
const FROM = new Date('2026-09-01T00:00:00+05:30');
const TO = new Date('2026-09-30T23:59:59.999+05:30');
const at = (s) => new Date(s + '+05:30');

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ({ gatherReportData } = require('../../src/routes/reports'));
  ({ resolveEmployee, buildEmployeeDays } = require('../../src/services/employee-days'));

  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Logged Errors Hospital', slug: `r17-${tag}`, weeklyOffDays: [0] } });
  orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const floor = await prisma.location.create({ data: { orgId, name: 'Floor 1', type: 'FLOOR', qrCode: `RSEVENTEEN${tag}F`.toUpperCase() } });
  const room = await prisma.location.create({ data: { orgId, name: 'Ward 1', type: 'ROOM', parentId: floor.id, qrCode: `RSEVENTEEN${tag}R`.toUpperCase() } });
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: room.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  asha = await prisma.worker.create({ data: { orgId, name: 'Asha', employeeId: 'E-1' } });
  await prisma.cleaningRecord.create({ data: { orgId, locationId: room.id, supervisorId: sup.id, status: 'FLAGGED', cleanedAt: at('2026-09-02T08:00:00'), workers: { connect: [{ id: asha.id }] } } });
  await prisma.ticket.create({ data: { orgId, locationId: room.id, title: 'Complaint', createdAt: at('2026-09-03T10:00:00') } });
  await prisma.attendance.create({ data: { orgId, workerId: asha.id, markedById: sup.id, date: new Date('2026-09-01T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor', locationId: floor.id } });
  const policy = await prisma.leavePolicy.create({ data: { orgId, name: 'Casual Leave', code: 'CL', type: 'PAID' } });
  await prisma.leaveBalance.create({ data: { orgId, workerId: asha.id, policyId: policy.id, year: 2026, balance: 5, totalCredited: 5 } });
});

after(async () => {
  if (prisma) await prisma.$disconnect();
});

// A pino-shaped logger that records error calls.
function spyLog() {
  const errors = [];
  return { errors, error: (obj, msg) => errors.push({ obj, msg }), warn() {}, info() {}, debug() {} };
}
// Make one Prisma method fail with `failure` while `fn` runs.
async function failing(model, method, failure, fn) {
  const real = prisma[model][method];
  prisma[model][method] = async () => { throw failure; };
  try { return await fn(); } finally { prisma[model][method] = real; }
}
// console.error calls while `fn` runs (employee-days has no request logger).
async function consoleErrors(fn) {
  const real = console.error;
  const calls = [];
  console.error = (...args) => calls.push(args);
  try { return { result: await fn(), calls }; } finally { console.error = real; }
}

test('the organisation report data logs nothing and fills every section when nothing fails', { skip }, async () => {
  const log = spyLog();
  const data = await gatherReportData(orgId, FROM, TO, log);
  assert.deepEqual(log.errors, []);
  assert.deepEqual(data.ticketStatusGroups.map(g => [g.status, g._count]), [['OPEN', 1]]);
  assert.deepEqual(data.attendanceGroups.find(g => g.status === 'PRESENT'), { status: 'PRESENT', _count: 1 });
  assert.equal(data.problemLocations.length, 1);
});

for (const [section, model, method, message, emptied] of [
  ['ticket groups and problem locations', 'ticket', 'groupBy', /reports\.(ticketGroups|problemLocations) failed/, d => d.ticketStatusGroups.length === 0 && d.problemLocations.length === 0],
  ['attendance', 'attendance', 'findMany', /reports\.attendance failed/, d => d.attendanceGroups.length === 0],
  ['round progress', 'cleaningSchedule', 'findMany', /reports\.shiftProgress failed/, d => d.shiftProgress === null && d.overdueToday === 0]
]) {
  test(`a failed ${section} query is logged with the real error, and the section stays empty as before`, { skip }, async () => {
    const failure = new Error(`forced ${model}.${method} failure`);
    const log = spyLog();
    const data = await failing(model, method, failure, () => gatherReportData(orgId, FROM, TO, log));
    assert.ok(emptied(data), 'section emptied as before');
    assert.ok(log.errors.length > 0, 'the failure was logged');
    for (const e of log.errors) {
      assert.match(e.msg, message);
      assert.equal(e.obj.reason, failure.message, 'the reason is logged, in the redacted form the app logs errors in');
    }
  });
}

test('a logged report failure never carries personal data from the error message', { skip }, async () => {
  const failure = new Error('forced failure for 9876543210 asha.k@example.com');
  const log = spyLog();
  await failing('attendance', 'findMany', failure, () => gatherReportData(orgId, FROM, TO, log));
  const text = JSON.stringify(log.errors);
  assert.ok(log.errors.length > 0, 'logged');
  assert.doesNotMatch(text, /9876543210|asha\.k@example\.com/);
});

test('employee day-by-day data logs nothing when nothing fails', { skip }, async () => {
  const ctx = await resolveEmployee(orgId, asha.id, 'worker');
  const { result, calls } = await consoleErrors(() => buildEmployeeDays(orgId, ctx, '2026-09-01', '2026-09-30'));
  assert.deepEqual(calls, []);
  assert.equal(result.days.find(d => d.date === '2026-09-01').location, 'Floor 1');
  assert.equal(result.leave.balances.length, 1);
});

for (const [model, method, check] of [
  ['leaveBalance', 'findMany', r => r.leave.balances.length === 0],
  ['leaveTransaction', 'findMany', r => r.days.every(d => d.leave.length === 0)],
  ['location', 'findMany', r => r.days.find(d => d.date === '2026-09-01').location === null],
  ['auditLog', 'findMany', r => r.days.every(d => d.audit.length === 0)]
]) {
  test(`employee day-by-day data logs a failed ${model}.${method} with the real error`, { skip }, async () => {
    const ctx = await resolveEmployee(orgId, asha.id, 'worker');
    const failure = new Error(`forced ${model}.${method} failure`);
    const { result, calls } = await consoleErrors(() => failing(model, method, failure, () => buildEmployeeDays(orgId, ctx, '2026-09-01', '2026-09-30')));
    assert.ok(check(result), 'section degraded as before');
    assert.equal(calls.length, 1, 'the failure was logged once');
    assert.match(String(calls[0][0]), /^\[employee-days\] /);
    assert.ok(calls[0].includes(failure.message), 'the reason is logged, redacted');
  });
}

test('employee day-by-day data logs a failed full cleaning count and keeps the 500 shown', { skip }, async () => {
  const ctx = await resolveEmployee(orgId, asha.id, 'worker');
  // 500 cleanings come back (the day-by-day limit), so the full count is asked for; it fails.
  const fake = Array.from({ length: 500 }, () => ({ cleanedAt: at('2026-09-02T08:00:00'), shift: 'MORNING', status: 'SUBMITTED', isLate: false, notes: null, location: null, images: [] }));
  const realFindMany = prisma.cleaningRecord.findMany;
  prisma.cleaningRecord.findMany = async () => fake;
  const failure = new Error('forced cleaningRecord.count failure');
  try {
    const { result, calls } = await consoleErrors(() => failing('cleaningRecord', 'count', failure, () => buildEmployeeDays(orgId, ctx, '2026-09-01', '2026-09-30')));
    assert.equal(result.cleaning.total, 500);
    assert.equal(calls.length, 1, 'the failure was logged once');
    assert.ok(calls[0].includes(failure.message), 'the reason is logged, redacted');
  } finally {
    prisma.cleaningRecord.findMany = realFindMany;
  }
});

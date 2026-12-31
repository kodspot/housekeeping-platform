'use strict';

// BUGS.md G5: with floor check-in on, a supervisor's first floor check-in waits for their own
// attendance, and the phone offers attendance only once the hospital has an active work shift
// (supervisor-scan.html renderAttendanceSection). The day-1 checklist asks for one.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, jwt;
const tag = crypto.randomUUID().slice(0, 8);
const tokenFor = (u) => jwt.sign({ userId: u.id, orgId: u.orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
const get = async (user) => (await app.inject({ method: 'GET', url: '/api/analytics/onboarding', headers: { authorization: `Bearer ${tokenFor(user)}` } })).json();

async function hospital(name, floorCheckIn) {
  const t = `${tag}${name}`.toLowerCase();
  const org = await prisma.organization.create({ data: { name: `Onboarding WS ${name}`, slug: `onbws-${t}` } });
  if (floorCheckIn) await prisma.orgSetting.create({ data: { orgId: org.id, key: 'supervisor.floorCheckInRequired', value: true } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `admws-${t}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  return { orgId: org.id, admin };
}
const shift = (orgId, isActive = true) => prisma.workShift.create({ data: { orgId, name: `Day ${crypto.randomUUID().slice(0, 6)}`, startHour: 9, startMin: 0, endHour: 17, endMin: 0, isActive } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  jwt = require('jsonwebtoken');
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('with floor check-in on, the checklist asks for an active work shift of the hospital\'s own', { skip }, async () => {
  const a = await hospital('a', true);
  const b = await hospital('b', true);
  const off = await hospital('off', false);

  let d = await get(a.admin);
  assert.equal(d.workShiftNeeded, true, 'floor check-in on: supervisors need a work shift to mark attendance');
  assert.equal(d.workShifts, 0);

  // Only active shifts count: the phone lists active ones only.
  await shift(a.orgId, false);
  assert.equal((await get(a.admin)).workShifts, 0);
  await shift(a.orgId);
  assert.equal((await get(a.admin)).workShifts, 1);

  // Hospital B sees nothing of A's shift.
  d = await get(b.admin);
  assert.equal(d.workShiftNeeded, true);
  assert.equal(d.workShifts, 0);

  // Floor check-in off: the step is not asked for.
  assert.equal((await get(off.admin)).workShiftNeeded, false);

  // Attendance off: no check-in, no step.
  await prisma.organization.update({ where: { id: b.orgId }, data: { attendanceMode: 'off' } });
  assert.equal((await get(b.admin)).workShiftNeeded, false);
});

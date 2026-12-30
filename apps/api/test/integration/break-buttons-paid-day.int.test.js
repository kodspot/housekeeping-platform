'use strict';

// W18: the break-status answer tells the supervisor's page when breaks are part of the paid
// day (semi mode, the most used work shift says so), so it shows no Break buttons.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app;

async function hospital(name, attendanceMode, autoDeductBreaks) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: 'Meena', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  await prisma.workShift.create({
    data: { orgId: org.id, name: 'Day 9-5', startHour: 9, endHour: 17, autoDeductBreaks, breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }] }
  });
  return require('jsonwebtoken').sign({ userId: sup.id, orgId: org.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}
const status = async (token) => {
  const res = await app.inject({ method: 'GET', url: '/api/time-punch/break-status?date=2026-09-17&shift=GENERAL', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('semi mode: paid-day breaks say so, unpaid breaks do not; each hospital gets its own answer', { skip }, async () => {
  const paid = await hospital('Breakspaid', 'semi', false);
  const unpaid = await hospital('Breaksunpaid', 'semi', true);
  const a = await status(paid), b = await status(unpaid);
  assert.equal(a.breaksPaid, true);
  assert.equal(b.breaksPaid, false);
  assert.deepEqual(a.breakConfig.map(x => x.name), ['Lunch'], 'the planned breaks are still listed');
});

test('advanced mode measures breaks from the buttons whatever the work shift says', { skip }, async () => {
  assert.equal((await status(await hospital('Breaksadv', 'advanced', false))).breaksPaid, false);
});

'use strict';

// Bug A2: clock-in hours ignored the hospital's default work shift.
// Scenario: a hospital in "semi" attendance mode has one work shift, Day 9-5 with a one-hour
// lunch, set as its default (July 2026: workers without their own work shift follow it).
// A supervisor's own linked worker never has a work shift. Punched in at 09:00 and out at
// 17:00, the hours were measured against the Morning cleaning round (06:00-14:00) instead:
// three hours late every day.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = '2026-09-17';
const ist = (hhmm) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();
let prisma, app;

async function hospital(name, withDefault) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'MORNING', startHour: 6, endHour: 14 } });
  const day = await prisma.workShift.create({
    data: { orgId, name: 'Day 9-5', startHour: 9, endHour: 17, breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 60 }] }
  });
  if (withDefault) await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: day.id } });
  const worker = await prisma.worker.create({ data: { orgId, name: 'Sup Worker' } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, worker, token };
}

async function punchDay(h) {
  let res;
  for (const [punchType, at] of [['IN', '09:00'], ['OUT', '17:00']]) {
    res = await app.inject({
      method: 'POST', url: '/api/time-punch', headers: { authorization: `Bearer ${h.token}` },
      payload: { workerId: h.worker.id, date: DAY, punchType, punchTime: ist(at) }
    });
    assert.equal(res.statusCode, 200, res.body);
  }
  return res.json().attendance;
}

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

test('a worker without a work shift is measured against the hospital default work shift', { skip }, async () => {
  const att = await punchDay(await hospital('Punchdef', true));
  assert.ok(att, 'hours were calculated');
  assert.equal(att.expectedWorkMins, 420, '9-5 less one hour of lunch');
  assert.equal(att.totalWorkMins, 420);
  assert.equal(att.lateByMins, 0, 'on time for 09:00');
  assert.equal(att.overtimeMins, 0);
  assert.equal(att.status, 'PRESENT');
});

test('a hospital with no default work shift keeps the cleaning round times, as before', { skip }, async () => {
  const att = await punchDay(await hospital('Punchnodef', false));
  assert.ok(att, 'hours were calculated');
  assert.equal(att.expectedWorkMins, 480, 'the 06:00-14:00 round');
  assert.equal(att.lateByMins, 180);
});

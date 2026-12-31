'use strict';

// Reports count past days by each place's cleaning schedule as it is today, so changing a schedule
// moves past percentages. Until 31 Dec 2026 nothing recorded that a schedule was changed. Now the
// audit log keeps who changed it, when, from what and to what; saving it unchanged leaves no row.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app, org, admin, room, token, otherToken;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const sign = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId: u.orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const hospital = async (n) => {
    const o = await prisma.organization.create({ data: { name: `Schedule Hospital ${n}`, slug: `sched-${n}-${tag}` } });
    return [o, await prisma.user.create({ data: { orgId: o.id, name: 'Admin', role: 'ADMIN', email: `sched-${n}-${tag}@example.invalid`, passwordHash: 'x' } })];
  };
  [org, admin] = await hospital(1);
  const [, otherAdmin] = await hospital(2);
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Room 101', type: 'ROOM', qrCode: `SCH${tag}`.toUpperCase() } });
  token = sign(admin); otherToken = sign(otherAdmin);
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

const save = (payload, bearer = token) => app.inject({ method: 'PUT', url: `/api/locations/${room.id}/schedule`, payload, headers: { authorization: `Bearer ${bearer}` } });
const kept = async (n) => { // the audit row is written without being waited for
  for (let i = 0; i < 40; i++) {
    const rows = await prisma.auditLog.findMany({ where: { action: 'cleaning_schedule_changed', entityId: room.id }, orderBy: { createdAt: 'asc' } });
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
  return [];
};

test('a changed cleaning schedule is kept in the audit log with the old and the new rounds', { skip }, async () => {
  assert.equal((await save({ frequency: 'ONCE_DAILY', shifts: ['MORNING', 'AFTERNOON'] })).statusCode, 200);
  await kept(1);
  assert.equal((await save({ frequency: 'ONCE_DAILY', shifts: ['MORNING', 'AFTERNOON'] })).statusCode, 200, 'saved again, nothing changed');
  assert.equal((await save({ frequency: 'ONCE_DAILY', shifts: ['MORNING'] })).statusCode, 200);
  const rows = await kept(2);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].orgId, rows[0].actorId, rows[0].oldValue], [org.id, admin.id, null]);
  assert.deepEqual(rows[0].newValue, { locationName: 'Room 101', frequency: 'ONCE_DAILY', shifts: ['MORNING', 'AFTERNOON'], isActive: true });
  assert.deepEqual(rows[1].oldValue.shifts, ['MORNING', 'AFTERNOON']);
  assert.deepEqual(rows[1].newValue.shifts, ['MORNING']);
});

test('another hospital cannot change the schedule, and leaves nothing behind', { skip }, async () => {
  const n = (await kept(2)).length;
  assert.equal((await save({ frequency: 'WEEKLY', shifts: ['NIGHT'] }, otherToken)).statusCode, 404);
  assert.deepEqual((await prisma.cleaningSchedule.findUnique({ where: { locationId: room.id } })).shifts, ['MORNING']);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await kept(n)).length, n);
});

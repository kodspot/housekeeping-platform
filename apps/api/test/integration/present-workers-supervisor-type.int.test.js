'use strict';

// W3: the floor's "present" list says which person is a supervisor's own staff record, so the
// cleaning form can list her without ticking her as someone who cleaned.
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
let prisma, app, h, other;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}` } });
  const orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Meena', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const own = await prisma.worker.create({ data: { orgId, name: 'Meena', type: 'SUPERVISOR', linkedUserId: sup.id } });
  const ravi = await prisma.worker.create({ data: { orgId, name: 'Ravi' } });
  const floor = await prisma.location.create({ data: { orgId, name: 'Floor 1', type: 'FLOOR', qrCode: `${tag}-f1` } });
  const date = new Date(DAY + 'T00:00:00Z');
  // Both marked Present at this floor's poster.
  await prisma.attendance.createMany({ data: [own, ravi].map(w => ({ orgId, workerId: w.id, markedById: sup.id, date, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor', locationId: floor.id })) });
  const token = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { floor, token };
}
const present = (who, floor) => app.inject({ method: 'GET', url: `/api/attendance/present-workers?date=${DAY}&locationId=${floor.id}`, headers: { authorization: `Bearer ${who.token}` } });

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
  h = await hospital('Presenttype');
  other = await hospital('Presenttypeother');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('the present list says who is a supervisor\'s own record', { skip }, async () => {
  const res = await present(h, h.floor);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().workers.map(w => [w.name, w.type]).sort(), [['Meena', 'SUPERVISOR'], ['Ravi', 'WORKER']]);
});

test('another hospital cannot read this floor\'s present list', { skip }, async () => {
  assert.equal((await present(other, h.floor)).statusCode, 404);
});

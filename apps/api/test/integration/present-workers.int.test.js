'use strict';

// "Present on this floor" (the cleaning screen pins these workers at the top, ticked).
// Owner rule 2026-12-07: a worker is marked once a day and shows on every floor where a
// supervisor added them to that floor's roster, besides the floor where they were marked.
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
let prisma, app, supToken, floor1, floor2, asha, ravi, meena;

const presentOn = async (floor) => {
  const res = await app.inject({
    method: 'GET', url: `/api/attendance/present-workers?date=${DAY}&locationId=${floor.id}`,
    headers: { authorization: `Bearer ${supToken}` }
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().workers.map((w) => w.name).sort();
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Floors Hospital', slug: `floors-${tag}` } });
  const orgId = org.id;
  const sup = (name) => prisma.user.create({ data: { orgId, name, role: 'SUPERVISOR', email: `${name.replace(/\W/g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
  const sup1 = await sup('Sup One');
  const sup2 = await sup('Sup Two');
  const loc = (name, type, parentId) => prisma.location.create({ data: { orgId, name, type, parentId, qrCode: `FL-${tag}-${name.replace(/\W/g, '')}` } });
  const building = await loc('Main', 'BUILDING');
  floor1 = await loc('Floor 1', 'FLOOR', building.id);
  floor2 = await loc('Floor 2', 'FLOOR', building.id);
  const worker = (name) => prisma.worker.create({ data: { orgId, name } });
  [asha, ravi, meena] = [await worker('Asha'), await worker('Ravi'), await worker('Meena')];
  const date = new Date(DAY + 'T00:00:00Z');
  const mark = (w, status, locationId = null) => prisma.attendance.create({ data: { orgId, workerId: w.id, markedById: sup1.id, date, shift: 'GENERAL', status, locationId, source: 'supervisor' } });
  const roster = (s, floor, workers) => prisma.dutyRoster.create({
    data: { orgId, date, shift: 'GENERAL', locationId: floor.id, supervisorId: s.id, workers: { create: workers.map((w) => ({ workerId: w.id })) } }
  });

  // Asha marked herself at floor 1's QR; supervisor two later added her to floor 2.
  await mark(asha, 'PRESENT', floor1.id);
  await roster(sup2, floor2, [asha, meena]);
  // Ravi on supervisor one's floor-1 roster, marked from the roster (no floor stored).
  await mark(ravi, 'PRESENT');
  await roster(sup1, floor1, [ravi]);
  // Meena is on floor 2's roster but absent.
  await mark(meena, 'ABSENT');

  supToken = require('jsonwebtoken').sign({ userId: sup1.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('a worker marked on one floor also shows on every floor a supervisor added them to', { skip }, async () => {
  assert.deepEqual(await presentOn(floor1), ['Asha', 'Ravi']);
  assert.deepEqual(await presentOn(floor2), ['Asha']);
});

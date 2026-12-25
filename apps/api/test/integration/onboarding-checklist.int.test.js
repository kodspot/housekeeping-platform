'use strict';

// Master plan M45: the admin home shows a new hospital a day-1 checklist (rooms, schedules,
// floor posters when floor check-in is on, workers, supervisors, first cleaning). One small
// answer of counts, limited to the admin's own hospital.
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
const get = (user) => app.inject({ method: 'GET', url: '/api/analytics/onboarding', headers: { authorization: `Bearer ${tokenFor(user)}` } });

async function hospital(name) {
  const t = `${tag}${name}`.toLowerCase();
  const org = await prisma.organization.create({ data: { name: `Onboarding ${name}`, slug: `onb-${t}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `adm-${t}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  return { orgId: org.id, admin };
}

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

test('a new hospital\'s checklist counts its own setup only; another hospital sees nothing of it', { skip }, async () => {
  const a = await hospital('a');
  const b = await hospital('b');
  // Hospital B starts with floor check-in on, as every hospital created now does.
  await prisma.orgSetting.create({ data: { orgId: b.orgId, key: 'supervisor.floorCheckInRequired', value: true } });

  // Empty hospital: nothing done yet.
  let res = await get(a.admin);
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  assert.deepEqual(res.json(), { rooms: 0, scheduledRooms: 0, workers: 0, supervisors: 0, firstCleaning: false, floorPostersNeeded: false, floorCheckedIn: false, workShiftNeeded: false, workShifts: 0 });

  // Hospital A sets itself up: a floor with three rooms, two of them on a schedule, a worker,
  // a supervisor (with the linked attendance worker, which is not a "worker") and a cleaning.
  const q = `ON${tag.toUpperCase()}`;
  const floor = await prisma.location.create({ data: { orgId: a.orgId, name: 'Floor 1', type: 'FLOOR', qrCode: `${q}F` } });
  const rooms = [];
  for (const n of [1, 2, 3]) rooms.push(await prisma.location.create({ data: { orgId: a.orgId, name: `Room ${n}`, type: 'ROOM', parentId: floor.id, qrCode: `${q}R${n}` } }));
  await prisma.location.create({ data: { orgId: a.orgId, name: 'Old room', type: 'ROOM', parentId: floor.id, qrCode: `${q}X`, isActive: false } });
  for (const r of rooms.slice(0, 2)) await prisma.cleaningSchedule.create({ data: { orgId: a.orgId, locationId: r.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  const worker = await prisma.worker.create({ data: { orgId: a.orgId, name: 'Asha' } });
  const sup = await prisma.user.create({ data: { orgId: a.orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.worker.create({ data: { orgId: a.orgId, name: 'Ravi', type: 'SUPERVISOR', linkedUserId: sup.id } });
  await prisma.cleaningRecord.create({ data: { orgId: a.orgId, locationId: rooms[0].id, supervisorId: sup.id, workers: { connect: [{ id: worker.id }] } } });

  res = await get(a.admin);
  assert.deepEqual(res.json(), { rooms: 3, scheduledRooms: 2, workers: 1, supervisors: 1, firstCleaning: true, floorPostersNeeded: false, floorCheckedIn: false, workShiftNeeded: false, workShifts: 0 });

  // Hospital B: none of A's setup shows; floor posters are asked for once it has a floor.
  res = await get(b.admin);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { rooms: 0, scheduledRooms: 0, workers: 0, supervisors: 0, firstCleaning: false, floorPostersNeeded: false, floorCheckedIn: false, workShiftNeeded: true, workShifts: 0 });
  const bFloor = await prisma.location.create({ data: { orgId: b.orgId, name: 'Floor 1', type: 'FLOOR', qrCode: `${q}BF` } });
  assert.equal((await get(b.admin)).json().floorPostersNeeded, true);
  // A floor check-in in hospital A does not tick B's poster step.
  await prisma.floorCheckIn.create({ data: { orgId: a.orgId, supervisorId: sup.id, locationId: floor.id, date: new Date('2026-09-17T00:00:00Z'), scannedAt: new Date(), endsAt: new Date(Date.now() + 3600e3), method: 'FLOOR_QR', byUserId: sup.id } });
  assert.equal((await get(b.admin)).json().floorCheckedIn, false);
  const bSup = await prisma.user.create({ data: { orgId: b.orgId, name: 'Sita', email: `supb-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.floorCheckIn.create({ data: { orgId: b.orgId, supervisorId: bSup.id, locationId: bFloor.id, date: new Date('2026-09-17T00:00:00Z'), scannedAt: new Date(), endsAt: new Date(Date.now() + 3600e3), method: 'FLOOR_QR', byUserId: bSup.id } });
  assert.equal((await get(b.admin)).json().floorCheckedIn, true);

  // Admins only: a supervisor is refused.
  assert.equal((await get(sup)).statusCode, 403);
});

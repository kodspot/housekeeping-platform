'use strict';

// Master audit M44 (day-1 onboarding): rooms could only be added one at a time, so a 150-bed
// hospital needed hundreds of separate saves before it could start. POST /locations/bulk adds a
// list of names under one parent in one go, with the same checks as a single add, all or nothing.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, orgId, floor, otherFloor, adminToken, supToken;
const bulk = (body, token = adminToken) => app.inject({ method: 'POST', url: '/api/locations/bulk', payload: body, headers: { authorization: `Bearer ${token}` } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  orgId = (await prisma.organization.create({ data: { name: 'Bulk Hospital', slug: `bulk-${tag}` } })).id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `bulk-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `bulk-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  floor = await prisma.location.create({ data: { orgId, name: 'Floor 1', type: 'FLOOR', qrCode: `BLKF${tag.toUpperCase()}` } });
  await prisma.location.create({ data: { orgId, name: 'Room 101', type: 'ROOM', parentId: floor.id, qrCode: `BLKR${tag.toUpperCase()}` } });
  const otherOrg = (await prisma.organization.create({ data: { name: 'Other', slug: `bulk-other-${tag}` } })).id;
  otherFloor = await prisma.location.create({ data: { orgId: otherOrg, name: 'Their Floor', type: 'FLOOR', qrCode: `BLKO${tag.toUpperCase()}` } });
  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  supToken = jwt.sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('150 rooms are added under the floor in one go, each with its own QR code', { skip }, async () => {
  const names = Array.from({ length: 150 }, (_, i) => `Room ${201 + i}`);
  const res = await bulk({ parentId: floor.id, type: 'ROOM', names });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().count, 150);
  const rooms = await prisma.location.findMany({ where: { orgId, parentId: floor.id, name: { in: names } }, select: { qrCode: true, type: true } });
  assert.equal(rooms.length, 150);
  assert.ok(rooms.every((r) => r.type === 'ROOM' && /^[A-Z0-9]{8}$/.test(r.qrCode)));
  assert.equal(new Set(rooms.map((r) => r.qrCode)).size, 150, 'QR codes are unique');
  assert.equal(await prisma.auditLog.count({ where: { orgId, action: 'location_bulk_created' } }), 1, 'one audit row');
});

test('a name that already exists under the parent: nothing is added', { skip }, async () => {
  const before = await prisma.location.count({ where: { orgId } });
  const res = await bulk({ parentId: floor.id, type: 'ROOM', names: ['Room 900', 'Room 101'] });
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /Room 101/);
  assert.equal(await prisma.location.count({ where: { orgId } }), before);
});

test('the same name twice in the list is refused', { skip }, async () => {
  const res = await bulk({ parentId: floor.id, type: 'ROOM', names: ['Room 950', 'room 950 '] });
  assert.equal(res.statusCode, 400);
});

test('another hospital\'s floor is refused (hospital wall)', { skip }, async () => {
  const res = await bulk({ parentId: otherFloor.id, type: 'ROOM', names: ['Sneaky Room'] });
  assert.equal(res.statusCode, 400);
  assert.equal(await prisma.location.count({ where: { parentId: otherFloor.id } }), 0);
});

test('supervisors cannot add rooms; more than 300 names at once is refused', { skip }, async () => {
  assert.equal((await bulk({ parentId: floor.id, type: 'ROOM', names: ['X'] }, supToken)).statusCode, 403);
  assert.equal((await bulk({ parentId: floor.id, type: 'ROOM', names: Array.from({ length: 301 }, (_, i) => 'R' + i) })).statusCode, 400);
});

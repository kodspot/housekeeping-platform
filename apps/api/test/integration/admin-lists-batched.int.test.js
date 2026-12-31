'use strict';

// Master audit M60: the admin vacant-room list and floor check-in list ran several queries per
// row (the room's path, the first cleaning) and stopped at 500 rows without saying so. The
// look-ups are now batched (a fixed number of queries for the whole list) and the answer gains
// truncated: true when the 500 limit cut it. Every existing field stays the same.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, adminToken, otherToken, orgId, supId, block, floors, rooms;
let counting = false, queries = 0;
const get = (url, token = adminToken) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
async function countQueries(fn) {
  queries = 0; counting = true;
  try { return await fn(); } finally { counting = false; }
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  // Counts the per-row look-ups only: location paths and first cleanings. Not the login checks,
  // and not the start-up QR clean-up in locations.js (findUnique/update), which can still be
  // running when other tests share the database.
  prisma.$use(async (params, next) => {
    const lookUp = (params.model === 'Location' && /^find(First|Many)$/.test(params.action)) || params.model === 'CleaningRecord' || params.action === 'queryRaw';
    if (counting && lookUp) queries++;
    return next(params);
  });
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const T = tag.toUpperCase();
  orgId = (await prisma.organization.create({ data: { name: 'Lists Hospital', slug: `lists-${tag}` } })).id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `lists-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  supId = (await prisma.user.create({ data: { orgId, name: 'Sup Asha', email: `lists-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } })).id;
  block = await prisma.location.create({ data: { orgId, name: 'Block A', type: 'BUILDING', qrCode: `LSB${T}` } });
  floors = [];
  rooms = [];
  for (let f = 1; f <= 3; f++) {
    const floor = await prisma.location.create({ data: { orgId, name: `Floor ${f}`, type: 'FLOOR', parentId: block.id, qrCode: `LSF${f}${T}` } });
    floors.push(floor);
    for (let r = 1; r <= 4; r++) {
      rooms.push(await prisma.location.create({ data: { orgId, name: `Room ${f}0${r}`, type: 'ROOM', parentId: floor.id, qrCode: `LSR${f}${r}${T}` } }));
    }
  }
  const otherOrg = (await prisma.organization.create({ data: { name: 'Other', slug: `lists-other-${tag}` } })).id;
  const otherAdmin = await prisma.user.create({ data: { orgId: otherOrg, name: 'Other', email: `lists-other-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  otherToken = jwt.sign({ userId: otherAdmin.id, orgId: otherOrg, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('vacancy list: room paths and first cleaning are right, with a fixed number of queries', { skip }, async () => {
  // 12 open vacancies on 1 Sep 2026 (India), one per room.
  const t0 = new Date('2026-09-01T08:00:00+05:30').getTime();
  for (const [i, room] of rooms.entries()) {
    await prisma.roomVacancy.create({ data: { orgId, locationId: room.id, vacantAt: new Date(t0 + i * 60000), vacantById: supId, photoUrl: `/images/uploads/${orgId}/v${i}.jpg` } });
  }
  // Room 101: one cleaning before the mark (does not count), two after (the first counts).
  await prisma.cleaningRecord.create({ data: { orgId, locationId: rooms[0].id, supervisorId: supId, cleanedAt: new Date(t0 - 3600000) } });
  await prisma.cleaningRecord.create({ data: { orgId, locationId: rooms[0].id, supervisorId: supId, cleanedAt: new Date(t0 + 7200000) } });
  await prisma.cleaningRecord.create({ data: { orgId, locationId: rooms[0].id, supervisorId: supId, cleanedAt: new Date(t0 + 3600000) } });

  const res = await countQueries(() => get('/api/room-vacancies?state=open'));
  assert.equal(res.statusCode, 200, res.body);
  const list = res.json().vacancies;
  assert.equal(list.length, 12);
  assert.equal(list[0].roomName, 'Block A → Floor 1 → Room 101');
  assert.equal(list[0].cleanedSince, new Date(t0 + 3600000).toISOString());
  assert.equal(list[0].vacantByName, 'Sup Asha');
  assert.equal(list[0].status, 'VACANT');
  assert.equal(list[11].roomName, 'Block A → Floor 3 → Room 304');
  assert.equal(list[11].cleanedSince, null);
  assert.deepEqual(Object.keys(list[0]).sort(), ['cleanedSince', 'createdAt', 'endReason', 'id', 'locationId', 'occupiedAt', 'occupiedByName',
    'photoUrl', 'rejectReason', 'rejectedAt', 'rejectedByName', 'roomName', 'status', 'vacantAt', 'vacantByName'].sort());
  assert.ok(queries <= 5, `12 rows took ${queries} queries`);
  assert.equal(res.json().truncated, false);
});

test('floor check-in list: floor paths and names are right, with a fixed number of queries', { skip }, async () => {
  const at = new Date('2026-09-02T09:00:00+05:30');
  for (const [i, floor] of floors.entries()) {
    for (let k = 0; k < 4; k++) {
      await prisma.floorCheckIn.create({ data: {
        orgId, supervisorId: supId, locationId: floor.id, date: new Date('2026-09-02T00:00:00Z'),
        scannedAt: new Date(at.getTime() + (i * 4 + k) * 60000), endsAt: new Date(at.getTime() + 3600000), method: 'FLOOR_QR', byUserId: supId
      } });
    }
  }
  const res = await countQueries(() => get('/api/floor-check-ins?date=2026-09-02'));
  assert.equal(res.statusCode, 200, res.body);
  const list = res.json().checkIns;
  assert.equal(list.length, 12);
  assert.equal(list[0].floorName, 'Block A → Floor 3');
  assert.equal(list[11].floorName, 'Block A → Floor 1');
  assert.equal(list[0].supervisorName, 'Sup Asha');
  assert.equal(list[0].byName, 'Sup Asha');
  assert.equal(list[0].active, false);
  assert.deepEqual(Object.keys(list[0]).sort(), ['active', 'byName', 'createdAt', 'endsAt', 'floorName', 'id', 'locationId', 'method',
    'photoUrl', 'reason', 'scannedAt', 'supervisorId', 'supervisorName'].sort());
  assert.ok(queries <= 4, `12 rows took ${queries} queries`);
  assert.equal(res.json().truncated, false);
});

test('more than 500 rows: the list says it was cut (truncated: true)', { skip }, async () => {
  const t0 = new Date('2026-08-01T08:00:00+05:30').getTime();
  await prisma.roomVacancy.createMany({ data: Array.from({ length: 501 }, (_, i) => ({
    orgId, locationId: rooms[i % rooms.length].id, vacantAt: new Date(t0 + i * 60000), occupiedAt: new Date(t0 + i * 60000 + 30000),
    vacantById: supId, occupiedById: supId, photoUrl: `/images/uploads/${orgId}/m${i}.jpg`
  })) });
  const v = (await get('/api/room-vacancies?state=all&from=2026-08-01&to=2026-08-01')).json();
  assert.equal(v.vacancies.length, 500);
  assert.equal(v.truncated, true);

  await prisma.floorCheckIn.createMany({ data: Array.from({ length: 501 }, (_, i) => ({
    orgId, supervisorId: supId, locationId: floors[i % 3].id, date: new Date('2026-08-03T00:00:00Z'),
    scannedAt: new Date(t0 + 2 * 86400000 + i * 60000), endsAt: new Date(t0 + 3 * 86400000), method: 'FLOOR_QR', byUserId: supId
  })) });
  const c = (await get('/api/floor-check-ins?date=2026-08-03')).json();
  assert.equal(c.checkIns.length, 500);
  assert.equal(c.truncated, true);
});

test('another hospital\'s admin sees none of these (hospital wall)', { skip }, async () => {
  const v = (await get('/api/room-vacancies?state=open', otherToken)).json();
  assert.deepEqual(v.vacancies, []);
  const c = (await get('/api/floor-check-ins?date=2026-09-02', otherToken)).json();
  assert.deepEqual(c.checkIns, []);
});

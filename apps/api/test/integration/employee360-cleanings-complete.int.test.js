'use strict';

// Bug R8: Employee 360 "Cleanings" stopped at 500, in the page and in the PDF.
// The day-by-day detail keeps only the most recent 500 cleaning records (a deliberate limit
// for memory, stated by `truncated`, `totalCount` and `limit` and in the PDF), but the
// summary numbers (Cleanings, flagged, late, by round, top rooms) were counted from those
// 500 only, so a busy worker's month showed "500 cleanings".
// Scenario: in September Asha is on 520 cleanings (52 flagged, 40 late) verified by
// supervisor Ravi. The admin opens Employee 360 for each of them for September.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, otherToken, asha, ravi;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');

  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Busy Worker Hospital', slug: `busy-${tag}` } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  ravi = await prisma.user.create({ data: { orgId, name: 'Ravi', role: 'SUPERVISOR', email: `ravi-${tag}@example.invalid`, passwordHash: 'x' } });
  asha = await prisma.worker.create({ data: { orgId, name: 'Asha', employeeId: 'E-1' } });
  const floor = await prisma.location.create({ data: { orgId, name: 'Floor A', type: 'FLOOR', qrCode: `BUSY-${tag}-F` } });
  const rooms = [];
  for (const n of [1, 2, 3, 4]) rooms.push(await prisma.location.create({ data: { orgId, name: `Room ${n}`, type: 'ROOM', parentId: floor.id, qrCode: `BUSY-${tag}-R${n}` } }));

  // 26 cleanings a day, 1-20 September, 06:00-14:20 India time: 13 morning, 13 afternoon rounds.
  // Rooms by n % 7: Room 1 224, Room 2 148, Room 3 74, Room 4 74.
  const records = [];
  for (let n = 0; n < 520; n++) {
    const day = 1 + Math.floor(n / 26), i = n % 26;
    records.push({
      id: crypto.randomUUID(), orgId, supervisorId: ravi.id, locationId: rooms[[0, 0, 0, 1, 1, 2, 3][n % 7]].id,
      shift: i < 13 ? 'MORNING' : 'AFTERNOON', status: n % 10 === 0 ? 'FLAGGED' : 'SUBMITTED', isLate: n % 13 === 0,
      cleanedAt: new Date(Date.parse(`2026-09-${String(day).padStart(2, '0')}T06:00:00+05:30`) + i * 20 * 60000)
    });
  }
  await prisma.cleaningRecord.createMany({ data: records });
  await prisma.worker.update({ where: { id: asha.id }, data: { cleaningRecords: { connect: records.map(r => ({ id: r.id })) } } });
  // Outside the period: not counted.
  await prisma.cleaningRecord.create({ data: { orgId, supervisorId: ravi.id, locationId: rooms[0].id, cleanedAt: new Date('2026-10-01T09:00:00+05:30'), workers: { connect: [{ id: asha.id }] } } });
  token = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `busy-other-${tag}` } });
  const otherAdmin = await prisma.user.create({ data: { orgId: other.id, name: 'Other Admin', role: 'ADMIN', email: `other-${tag}@example.invalid`, passwordHash: 'x' } });
  otherToken = jwt.sign({ userId: otherAdmin.id, orgId: other.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });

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

const days = (id, type, bearer) => app.inject({
  method: 'GET', url: `/api/employee360/${id}/days?type=${type}&from=2026-09-01&to=2026-09-30`, headers: { authorization: `Bearer ${bearer || token}` }
});
const whole = {
  total: 520, totalCount: 520, truncated: true, limit: 500, flagged: 52, late: 40,
  byShift: { MORNING: 260, AFTERNOON: 260 },
  topLocations: [
    { name: 'Floor A › Room 1', count: 224 }, { name: 'Floor A › Room 2', count: 148 },
    { name: 'Floor A › Room 3', count: 74 }, { name: 'Floor A › Room 4', count: 74 }
  ]
};

test('a worker\'s Employee 360 counts all 520 cleanings of the month, not the 500 shown day by day', { skip }, async () => {
  const res = await days(asha.id, 'worker');
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const body = res.json();
  assert.deepEqual(body.cleaning, whole);
  // The day-by-day detail still stops at the most recent 500 (stated above by truncated/limit).
  assert.equal(body.days.reduce((s, d) => s + d.cleaningCount, 0), 500);
});

test('a supervisor\'s Employee 360 counts all 520 cleanings they verified', { skip }, async () => {
  const res = await days(ravi.id, 'supervisor');
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.deepEqual(res.json().cleaning, whole);
});

test('the Employee 360 PDF still renders for the busy month', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: `/api/employee360/${asha.id}/report.pdf?type=worker&from=2026-09-01&to=2026-09-30`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
});

test('another hospital\'s admin cannot open these Employee 360 pages', { skip }, async () => {
  assert.equal((await days(asha.id, 'worker', otherToken)).statusCode, 404);
  assert.equal((await days(ravi.id, 'supervisor', otherToken)).statusCode, 404);
});

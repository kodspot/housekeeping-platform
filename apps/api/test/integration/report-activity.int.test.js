'use strict';

// Integration test: getReportActivity() must produce the same per-worker,
// per-supervisor and per-location counts as the nested-relation queries that
// GET /reports/full used before, and the real route must still render a PDF.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { rng, seedOrg } = require('./helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma;
let app;
let orgId;
let token;
let getReportActivity;

// Previous gatherReportData queries, kept verbatim as the oracle.
async function legacyActivity(db, org, fromDate, toDate) {
  const workersWithRecords = await db.worker.findMany({
    where: { orgId: org, isActive: true, type: 'WORKER' },
    select: {
      id: true, name: true, employeeId: true,
      cleaningRecords: { where: { cleanedAt: { gte: fromDate, lte: toDate } }, select: { id: true, status: true } }
    }
  });
  const supervisors = await db.user.findMany({
    where: { orgId: org, role: 'SUPERVISOR', isActive: true },
    select: {
      id: true, name: true, email: true,
      cleaningRecords: { where: { cleanedAt: { gte: fromDate, lte: toDate } }, select: { id: true } }
    }
  });
  const locations = await db.location.findMany({
    where: { orgId: org, isActive: true, type: { notIn: ['BUILDING', 'FLOOR'] } },
    select: {
      id: true, name: true, type: true,
      parent: { select: { name: true } },
      cleaningRecords: { where: { cleanedAt: { gte: fromDate, lte: toDate } }, select: { id: true, status: true } }
    }
  });
  const flaggedOf = (rs) => rs.filter((r) => r.status === 'FLAGGED').length;
  return {
    workers: workersWithRecords
      .map((w) => ({ id: w.id, name: w.name, employeeId: w.employeeId, cleanings: w.cleaningRecords.length, flagged: flaggedOf(w.cleaningRecords) }))
      .filter((w) => w.cleanings > 0),
    supervisors: supervisors.map((s) => ({ id: s.id, name: s.name, email: s.email, records: s.cleaningRecords.length })),
    locations: locations.map((l) => ({
      id: l.id, name: l.name, type: l.type, parentName: l.parent ? l.parent.name : null,
      cleanings: l.cleaningRecords.length, flagged: flaggedOf(l.cleaningRecords)
    }))
  };
}

const byId = (rows) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
const nameOrdered = (rows) => rows.every((r, i) => i === 0 || rows[i - 1].name < r.name || (rows[i - 1].name === r.name && rows[i - 1].id < r.id));

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ({ getReportActivity } = require('../../src/services/report-activity'));
  const seeded = await seedOrg(prisma, rng(31337), 'activity-a', { workers: 12, records: 260, tickets: 15 });
  await seedOrg(prisma, rng(7), 'activity-b', { workers: 5, records: 80, tickets: 4 }); // must not leak in
  orgId = seeded.orgId;

  // Edge cases the shared seed does not cover.
  const tag = orgId.slice(0, 8);
  const building = await prisma.location.create({ data: { orgId, name: 'Block East', type: 'BUILDING', qrCode: `act-${tag}-b` } });
  const floor = await prisma.location.create({ data: { orgId, name: 'Floor 2', type: 'FLOOR', parentId: building.id, qrCode: `act-${tag}-f` } });
  const childRoom = await prisma.location.create({ data: { orgId, name: 'Room 0', type: 'WASHROOM', parentId: floor.id, qrCode: `act-${tag}-c` } });
  const closedRoom = await prisma.location.create({ data: { orgId, name: 'Closed Room', type: 'ROOM', isActive: false, qrCode: `act-${tag}-x` } });
  const idleSup = await prisma.user.create({ data: { orgId, name: 'Sup Idle', email: `idle-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const goneSup = await prisma.user.create({ data: { orgId, name: 'Sup Gone', email: `gone-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR', isActive: false } });
  const supWorker = await prisma.worker.create({ data: { orgId, name: 'Lead Hand', type: 'SUPERVISOR' } });
  const coded = await prisma.worker.create({ data: { orgId, name: 'Worker A0', employeeId: `EMP-${tag}` } }); // same name as a seeded worker
  const r = rng(5);
  for (const [i, loc] of [childRoom, closedRoom, floor, building, childRoom, childRoom].entries()) {
    await prisma.cleaningRecord.create({
      data: {
        orgId, locationId: loc.id, supervisorId: i % 2 ? goneSup.id : seeded.adminId,
        status: i % 3 === 0 ? 'FLAGGED' : 'SUBMITTED',
        cleanedAt: new Date(Date.parse('2026-09-01T00:00:00Z') + Math.floor(r() * 40) * 86400000),
        workers: { connect: [{ id: supWorker.id }, { id: coded.id }] }
      }
    });
  }
  assert.ok(idleSup.id);

  token = require('jsonwebtoken').sign({ userId: seeded.adminId, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')();
  app.register(require('../../src/routes/reports'), { prefix: '/api' });
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

const ranges = [
  ['all history', '2019-12-31T18:30:00Z', '2026-12-31T18:29:59Z'],
  ['one month', '2026-09-14T18:30:00Z', '2026-10-14T18:29:59Z'],
  ['single day', '2026-10-01T18:30:00Z', '2026-10-02T18:29:59Z'],
  ['no records', '2025-01-01T00:00:00Z', '2025-01-31T00:00:00Z']
];

for (const [label, from, to] of ranges) {
  test(`report activity matches the nested-relation queries: ${label}`, { skip }, async () => {
    const fromDate = new Date(from);
    const toDate = new Date(to);
    const expected = await legacyActivity(prisma, orgId, fromDate, toDate);
    const actual = await getReportActivity(prisma, orgId, fromDate, toDate);

    assert.deepEqual(byId(actual.workers), byId(expected.workers));
    assert.deepEqual(byId(actual.supervisors), byId(expected.supervisors));
    assert.deepEqual(byId(actual.locations), byId(expected.locations));

    // Name order is what makes ties in the report deterministic.
    assert.ok(nameOrdered(actual.workers), 'workers in name order');
    assert.ok(nameOrdered(actual.supervisors), 'supervisors in name order');
    assert.ok(nameOrdered(actual.locations), 'locations in name order');
    if (label === 'all history') {
      assert.ok(actual.locations.some((l) => l.parentName === 'Floor 2' && l.cleanings > 0), 'child location carries its parent name');
      assert.ok(!actual.workers.some((w) => w.name === 'Lead Hand'), 'supervisor-type workers excluded');
      assert.ok(actual.supervisors.some((s) => s.name === 'Sup Idle' && s.records === 0), 'idle supervisors listed with 0');
    }
  });
}

// Owner decision 29 Dec 2026: the longest period is 366 days, as for the other reports (this test
// asked for 2020 to 2026; full-report-period.int.test.js checks that a longer one is refused).
test('GET /reports/full renders a PDF over the longest range (366 days)', { skip }, async () => {
  const res = await app.inject({
    method: 'GET',
    url: '/api/reports/full?from=2025-10-19&to=2026-10-19',
    headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
});

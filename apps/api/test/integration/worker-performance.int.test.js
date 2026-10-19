'use strict';

// Integration test: getWorkerPerformance() must return exactly what the
// previous nested-relation implementation of GET /analytics/workers returned.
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
let orgId;

// Previous implementation, kept verbatim (minus the HTTP wrapper) as the oracle.
async function legacyWorkerPerformance(db, org, dateFilter) {
  const hasDateFilter = Object.keys(dateFilter).length > 0;
  const workers = await db.worker.findMany({
    where: { orgId: org, isActive: true },
    select: {
      id: true, name: true, phone: true,
      cleaningRecords: {
        where: hasDateFilter ? { cleanedAt: dateFilter } : undefined,
        select: { id: true, status: true, locationId: true, supervisor: { select: { id: true, name: true } } }
      }
    },
    orderBy: { name: 'asc' }
  });
  const allLocationIds = new Set();
  for (const w of workers) for (const r of w.cleaningRecords) allLocationIds.add(r.locationId);
  const ticketsByLocation = new Map();
  if (allLocationIds.size > 0) {
    const groups = await db.ticket.groupBy({
      by: ['locationId'],
      where: { orgId: org, locationId: { in: [...allLocationIds] }, ...(hasDateFilter ? { createdAt: dateFilter } : {}) },
      _count: true
    });
    for (const g of groups) ticketsByLocation.set(g.locationId, g._count);
  }
  const result = workers.map((w) => {
    const records = w.cleaningRecords;
    const cleaningCount = records.length;
    const flaggedCount = records.filter((r) => r.status === 'FLAGGED').length;
    let locationTicketCount = 0;
    for (const locId of new Set(records.map((r) => r.locationId))) locationTicketCount += ticketsByLocation.get(locId) || 0;
    const supMap = new Map();
    for (const r of records) if (r.supervisor && !supMap.has(r.supervisor.id)) supMap.set(r.supervisor.id, r.supervisor.name);
    const supervisors = [...supMap.entries()].map(([id, name]) => ({ id, name }));
    return { id: w.id, name: w.name, phone: w.phone, cleaningCount, flaggedCount, locationTicketCount, supervisors, score: cleaningCount - flaggedCount * 3 - locationTicketCount };
  });
  result.sort((a, b) => b.score - a.score);
  return result;
}

function normalise(rows) {
  return rows.map((r) => ({ ...r, supervisors: [...r.supervisors].sort((a, b) => a.id.localeCompare(b.id)) }));
}

before(async () => {
  if (skip) return;
  const { PrismaClient } = require('@prisma/client');
  prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const rand = rng(20261019);
  ({ orgId } = await seedOrg(prisma, rand, 'perf-a', { workers: 7, records: 160, tickets: 18 }));
  await seedOrg(prisma, rand, 'perf-b', { workers: 3, records: 40, tickets: 6 }); // must not leak into org A
});

after(async () => { if (prisma) await prisma.$disconnect(); });

const cases = [
  ['no date range (dashboard default)', {}],
  ['from and to', { gte: new Date('2026-09-15T00:00:00Z'), lte: new Date('2026-10-05T23:59:59Z') }],
  ['from only', { gte: new Date('2026-10-01T00:00:00Z') }],
  ['to only', { lte: new Date('2026-09-20T23:59:59Z') }],
  ['range with no records', { gte: new Date('2027-01-01T00:00:00Z'), lte: new Date('2027-01-31T23:59:59Z') }]
];

for (const [name, filter] of cases) {
  test(`matches previous implementation: ${name}`, { skip }, async () => {
    const { getWorkerPerformance } = require('../../src/services/worker-performance');
    const expected = await legacyWorkerPerformance(prisma, orgId, filter);
    const actual = await getWorkerPerformance(prisma, orgId, filter);
    assert.ok(expected.length > 0);
    assert.deepEqual(normalise(actual), normalise(expected));
    // Worker order (score desc, then name) must match exactly, not just the set.
    assert.deepEqual(actual.map((w) => w.id), expected.map((w) => w.id));
    // supervisors are returned in name order
    for (const w of actual) {
      const names = w.supervisors.map((s) => s.name);
      assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
    }
  });
}

test('inactive workers are excluded and other organisations do not leak in', { skip }, async () => {
  const { getWorkerPerformance } = require('../../src/services/worker-performance');
  const actual = await getWorkerPerformance(prisma, orgId, {});
  const workers = await prisma.worker.findMany({ where: { orgId }, select: { id: true, isActive: true } });
  const active = new Set(workers.filter((w) => w.isActive).map((w) => w.id));
  assert.equal(actual.length, active.size);
  for (const w of actual) assert.ok(active.has(w.id));
});

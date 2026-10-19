'use strict';

// Integration test: getWorkerPerformance() must return exactly what the
// previous nested-relation implementation of GET /analytics/workers returned.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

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

// Deterministic pseudo-random generator so failures are reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

async function seedOrg(rand, label, { workers: nWorkers, records: nRecords, tickets: nTickets }) {
  const id = crypto.randomUUID();
  await prisma.organization.create({ data: { id, name: `${label} Org`, slug: `${label}-${id.slice(0, 8)}` } });
  const supervisors = [];
  for (const name of ['Sup C', 'Sup A', 'Sup B']) {
    supervisors.push(await prisma.user.create({ data: { orgId: id, name, email: `${name.replace(' ', '')}-${id.slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } }));
  }
  const workers = [];
  for (let i = 0; i < nWorkers; i++) {
    workers.push(await prisma.worker.create({ data: { orgId: id, name: `Worker ${String.fromCharCode(65 + (i % 26))}${i}`, phone: i % 2 ? `90000000${i}` : null, isActive: i !== nWorkers - 1 } }));
  }
  const locations = [];
  for (let i = 0; i < 5; i++) {
    locations.push(await prisma.location.create({ data: { orgId: id, name: `Room ${i}`, type: 'ROOM', qrCode: `${label}-${id.slice(0, 8)}-${i}` } }));
  }
  const start = Date.parse('2026-09-01T00:00:00Z');
  const span = Date.parse('2026-10-19T23:59:00Z') - start;
  for (let i = 0; i < nRecords; i++) {
    const linked = new Set();
    const n = 1 + Math.floor(rand() * 3);
    while (linked.size < n) linked.add(workers[Math.floor(rand() * workers.length)].id);
    await prisma.cleaningRecord.create({
      data: {
        orgId: id,
        locationId: locations[Math.floor(rand() * locations.length)].id,
        supervisorId: supervisors[Math.floor(rand() * supervisors.length)].id,
        status: rand() < 0.15 ? 'FLAGGED' : 'SUBMITTED',
        cleanedAt: new Date(start + Math.floor(rand() * span)),
        workers: { connect: [...linked].map((wid) => ({ id: wid })) }
      }
    });
  }
  for (let i = 0; i < nTickets; i++) {
    await prisma.ticket.create({
      data: { orgId: id, locationId: locations[Math.floor(rand() * locations.length)].id, title: `Ticket ${i}`, createdAt: new Date(start + Math.floor(rand() * span)) }
    });
  }
  return id;
}

function normalise(rows) {
  return rows.map((r) => ({ ...r, supervisors: [...r.supervisors].sort((a, b) => a.id.localeCompare(b.id)) }));
}

before(async () => {
  if (skip) return;
  const { PrismaClient } = require('@prisma/client');
  prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const rand = rng(20261019);
  orgId = await seedOrg(rand, 'perf-a', { workers: 7, records: 160, tickets: 18 });
  await seedOrg(rand, 'perf-b', { workers: 3, records: 40, tickets: 6 }); // must not leak into org A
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

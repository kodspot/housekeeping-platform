'use strict';

// Bug I1: the AI assistant's worker ranking ("Best Performers", "Areas to Improve", "top
// workers" in the chat) loaded every cleaning record the hospital ever had into the app
// just to count them, which can run the app (shared by every hospital) out of memory.
// The counts must be made in the database (as /analytics/workers does) and the answer
// must stay what it was.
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
let ai;
let orgA;
let linkedWorker; // a hospital-A worker wrongly linked to one hospital-B record

// The previous implementation, kept as it was, as the oracle.
async function legacyWorkersRanked(orgId) {
  const allWorkers = await prisma.worker.findMany({ where: { orgId, isActive: true }, select: { id: true, name: true } });
  const records = await prisma.cleaningRecord.findMany({ where: { orgId }, select: { status: true, workers: { select: { id: true } } } });
  const workerStats = new Map();
  for (const r of records) {
    for (const w of r.workers) {
      if (!workerStats.has(w.id)) workerStats.set(w.id, { cleaningCount: 0, flaggedCount: 0 });
      const entry = workerStats.get(w.id);
      entry.cleaningCount++;
      if (r.status === 'FLAGGED') entry.flaggedCount++;
    }
  }
  return allWorkers
    .map(w => {
      const stats = workerStats.get(w.id) || { cleaningCount: 0, flaggedCount: 0 };
      return { name: w.name, cleaningCount: stats.cleaningCount, flaggedCount: stats.flaggedCount, score: stats.cleaningCount - stats.flaggedCount * 3 };
    })
    .sort((a, b) => b.score - a.score);
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ai = require('../../src/routes/ai').dataForTests;
  const rand = rng(20261225);
  ({ orgId: orgA } = await seedOrg(prisma, rand, 'ai-rank-a', { workers: 7, records: 120, tickets: 0 }));
  const { orgId: orgB, adminId: adminB } = await seedOrg(prisma, rand, 'ai-rank-b', { workers: 3, records: 30, tickets: 0 });
  linkedWorker = await prisma.worker.findFirst({ where: { orgId: orgA, isActive: true }, orderBy: { name: 'asc' } });
  const roomB = await prisma.location.findFirst({ where: { orgId: orgB } });
  await prisma.cleaningRecord.create({
    data: { orgId: orgB, locationId: roomB.id, supervisorId: adminB, status: 'FLAGGED', workers: { connect: [{ id: linkedWorker.id }] } }
  });
});

after(async () => { if (prisma) await prisma.$disconnect(); });

test('counts in the database: no cleaning record is loaded into the app', { skip }, async () => {
  const total = await prisma.cleaningRecord.count({ where: { orgId: orgA } });
  const real = prisma.cleaningRecord.findMany;
  let loaded = 0;
  prisma.cleaningRecord.findMany = async (...args) => {
    const rows = await real.apply(prisma.cleaningRecord, args);
    loaded += rows.length;
    return rows;
  };
  try {
    await ai.fetchWorkersRanked(orgA);
  } finally {
    prisma.cleaningRecord.findMany = real;
  }
  assert.equal(loaded, 0, `the ranking loaded ${loaded} of the hospital's ${total} cleaning records into the app`);
});

test('the ranking is the same as before', { skip }, async () => {
  const expected = await legacyWorkersRanked(orgA);
  const actual = await ai.fetchWorkersRanked(orgA);
  assert.ok(expected.some(w => w.flaggedCount > 0), 'the seed has flagged records');
  const byScoreThenName = (a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  assert.deepEqual([...actual].sort(byScoreThenName), [...expected].sort(byScoreThenName));
  assert.deepEqual(actual.map(w => w.score), expected.map(w => w.score), 'same order by score');
});

test('another hospital is not counted: its records and workers stay out', { skip }, async () => {
  const actual = await ai.fetchWorkersRanked(orgA);
  assert.equal(actual.length, await prisma.worker.count({ where: { orgId: orgA, isActive: true } }));
  const own = await prisma.cleaningRecord.count({ where: { orgId: orgA, workers: { some: { id: linkedWorker.id } } } });
  const row = actual.find(w => w.name === linkedWorker.name);
  assert.equal(row.cleaningCount, own, 'the hospital-B record linked to this worker is not counted');
});

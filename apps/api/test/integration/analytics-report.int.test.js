'use strict';

// Integration test: GET /api/analytics/report through the real route, auth
// and role checks, against a disposable PostgreSQL database. The rankings and
// image totals are checked against an independent reference computed with
// Prisma nested relations (how the route used to compute them).
//
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { rng, seedOrg } = require('./helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let app;
let prisma;
let seeded;
let token;

async function reference(orgId, from, to) {
  const records = await prisma.cleaningRecord.findMany({
    where: { orgId, cleanedAt: { gte: from, lte: to } },
    select: {
      status: true,
      supervisor: { select: { id: true, name: true } },
      workers: { select: { id: true, name: true } },
      images: { select: { id: true } }
    }
  });
  const workers = new Map();
  const sups = new Map();
  let totalImages = 0;
  for (const r of records) {
    totalImages += r.images.length;
    for (const w of r.workers) {
      if (!workers.has(w.id)) workers.set(w.id, { id: w.id, name: w.name, records: 0, flagged: 0, images: 0 });
      const e = workers.get(w.id);
      e.records++;
      if (r.status === 'FLAGGED') e.flagged++;
      e.images += r.images.length;
    }
    if (!sups.has(r.supervisor.id)) sups.set(r.supervisor.id, { id: r.supervisor.id, name: r.supervisor.name, records: 0, flagged: 0 });
    const s = sups.get(r.supervisor.id);
    s.records++;
    if (r.status === 'FLAGGED') s.flagged++;
  }
  return { totalRecords: records.length, totalImages, workers: [...workers.values()], sups: [...sups.values()] };
}

// Top-10 must contain the highest counts; equal counts at the cut may be any of the tied entries.
function assertTopN(actual, all, extra) {
  const sorted = [...all].sort((a, b) => b.records - a.records);
  const expectedCounts = sorted.slice(0, 10).map((e) => e.records);
  assert.deepEqual(actual.map((e) => e.records), expectedCounts);
  const byId = new Map(all.map((e) => [e.id, e]));
  for (const e of actual) {
    const ref = byId.get(e.id);
    assert.ok(ref, `unexpected entry ${e.id}`);
    assert.deepEqual(e, { ...ref, ...extra(ref) });
  }
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  seeded = await seedOrg(prisma, rng(4242), 'report-a', { workers: 14, records: 220, tickets: 12 });
  await seedOrg(prisma, rng(99), 'report-b', { workers: 4, records: 60, tickets: 5 }); // must not leak in
  token = require('jsonwebtoken').sign({ userId: seeded.adminId, orgId: seeded.orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')();
  app.register(require('../../src/routes/analytics'), { prefix: '/api' });
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

for (const [from, to] of [['2026-09-01', '2026-10-19'], ['2026-09-20', '2026-10-05']]) {
  test(`report ${from}..${to}: rankings and totals match the nested-relation reference`, { skip }, async () => {
    const res = await app.inject({ method: 'GET', url: `/api/analytics/report?from=${from}&to=${to}`, headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    // Same IST day boundaries as the route.
    const ref = await reference(seeded.orgId, new Date(`${from}T00:00:00+05:30`), new Date(`${to}T23:59:59.999+05:30`));
    assert.equal(body.summary.totalRecords, ref.totalRecords);
    assert.equal(body.summary.totalImages, ref.totalImages);
    assert.ok(body.topWorkers.length > 0 && body.topSupervisors.length > 0);
    assertTopN(body.topWorkers, ref.workers, (w) => ({
      flaggedRate: w.records > 0 ? Math.round(w.flagged / w.records * 1000) / 10 : 0,
      score: w.records - w.flagged * 3
    }));
    assertTopN(body.topSupervisors, ref.sups, (s) => ({
      flaggedRate: s.records > 0 ? Math.round(s.flagged / s.records * 1000) / 10 : 0
    }));
  });
}

// The report loops every room over every day of the range on the one thread all hospitals
// share; a range of centuries froze the app (MASTER_SAAS_PLAN M3). Up to 366 days, as the
// attendance report.
test('report refuses a range over 366 days and still answers 366', { skip }, async () => {
  const get = (from, to) => app.inject({ method: 'GET', url: `/api/analytics/report?from=${from}&to=${to}`, headers: { authorization: `Bearer ${token}` } });
  const tooLong = await get('2000-01-01', '2026-10-19');
  assert.equal(tooLong.statusCode, 400);
  assert.match(tooLong.json().error, /366 days/);
  assert.equal((await get('2025-10-19', '2026-10-20')).statusCode, 400); // 367 days
  assert.equal((await get('2025-10-20', '2026-10-20')).statusCode, 200); // 366 days
});

test('report requires an admin token', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/analytics/report?from=2026-09-01&to=2026-10-19' });
  assert.equal(res.statusCode, 401);
});

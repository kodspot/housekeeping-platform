'use strict';

// GET /analytics/locations, /analytics/supervisors and /analytics/worker-performance loaded every
// cleaning record of the period (all history when no dates are given) only to count them: the
// pattern that OOM-killed the API on 2026-10-19 (/analytics/workers). They now count in the
// database. The answers must stay what the previous code gave: that code is kept below as the
// reference. The counts are limited to the hospital, so records another hospital holds are never
// counted here (for example a supervisor moved between hospitals before bug S3 was fixed).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { rng, seedOrg } = require('./helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FIXED_NOW = Date.parse('2026-10-20T12:00:00+05:30'); // the seeded records run 1 Sep - 19 Oct
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}

let prisma, app, A, C, tokenA, tokenC;
const get = async (token, url) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
  return res.json();
};
const json = (x) => JSON.parse(JSON.stringify(x)); // dates as an API answer gives them

// ── The previous route code: the reference (same queries, HTTP wrapper removed) ──
const istDayStart = (s) => new RealDate(s + 'T00:00:00+05:30');
const istDayEnd = (s) => new RealDate(s + 'T23:59:59.999+05:30');
function dateFilterOf(from, to) {
  const dateFilter = {};
  if (from) dateFilter.gte = istDayStart(from);
  if (to) dateFilter.lte = istDayEnd(to);
  return dateFilter;
}

async function oldLocations(orgId, from, to) {
  const dateFilter = dateFilterOf(from, to);
  const locations = await prisma.location.findMany({
    where: { orgId, isActive: true },
    select: {
      id: true, name: true, type: true,
      cleaningRecords: { where: Object.keys(dateFilter).length ? { cleanedAt: dateFilter } : undefined, select: { id: true } },
      cleaningSchedules: { select: { frequency: true, shifts: true } }
    },
    orderBy: [{ type: 'asc' }, { name: 'asc' }]
  });
  return locations.map((l) => ({ id: l.id, name: l.name, type: l.type, cleaningCount: l.cleaningRecords.length, schedule: l.cleaningSchedules[0] || null }));
}

// The seeded supervisors have no staff record, so their attendance is null.
async function oldSupervisors(orgId, from, to) {
  const dateFilter = dateFilterOf(from, to);
  const supervisors = await prisma.user.findMany({
    where: { orgId, role: 'SUPERVISOR', isActive: true },
    select: {
      id: true, name: true, email: true,
      cleaningRecords: { where: Object.keys(dateFilter).length ? { cleanedAt: dateFilter } : undefined, select: { id: true } }
    },
    orderBy: { name: 'asc' }
  });
  return supervisors.map((s) => ({ id: s.id, name: s.name, email: s.email, recordCount: s.cleaningRecords.length, attendance: null }))
    .sort((a, b) => b.recordCount - a.recordCount);
}

async function oldWorkerPerformance(orgId, days) {
  const sinceStr = new RealDate(FIXED_NOW + 5.5 * 3600000 - days * 86400000).toISOString().split('T')[0];
  const since = istDayStart(sinceStr);
  const workers = await prisma.worker.findMany({
    where: { orgId },
    select: {
      id: true, employeeId: true, name: true, isActive: true,
      cleaningRecords: { where: { cleanedAt: { gte: since } }, select: { cleanedAt: true, _count: { select: { images: true } } }, orderBy: { cleanedAt: 'desc' } }
    },
    orderBy: { name: 'asc' }
  });
  return { days, workers: workers.map((w) => ({
    id: w.id, employeeId: w.employeeId, name: w.name, isActive: w.isActive,
    totalRecords: w.cleaningRecords.length,
    totalImages: w.cleaningRecords.reduce((s, r) => s + r._count.images, 0),
    lastCleaningAt: w.cleaningRecords[0]?.cleanedAt || null
  })) };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedOrg(prisma, rng(5150), 'counts-a', { workers: 9, records: 180, tickets: 4 });
  const B = await seedOrg(prisma, rng(77), 'counts-b', { workers: 4, records: 50, tickets: 2 }); // must not leak into A
  const roomA = await prisma.location.findFirst({ where: { orgId: A.orgId }, orderBy: { name: 'asc' } });
  await prisma.cleaningSchedule.create({ data: { orgId: A.orgId, locationId: roomA.id, frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] } });

  // Hospital C: its supervisor Ravi's records are held by hospital B (made there before a move).
  const tag = crypto.randomUUID().slice(0, 8);
  const orgC = await prisma.organization.create({ data: { name: 'Moved Sup Hospital', slug: `moved-${tag}` } });
  const adminC = await prisma.user.create({ data: { orgId: orgC.id, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const ravi = await prisma.user.create({ data: { orgId: orgC.id, name: 'Ravi', email: `ravi-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const roomB = await prisma.location.findFirst({ where: { orgId: B.orgId } });
  for (let i = 0; i < 3; i++) {
    await prisma.cleaningRecord.create({ data: { orgId: B.orgId, locationId: roomB.id, supervisorId: ravi.id, cleanedAt: new RealDate(`2026-10-0${i + 1}T10:00:00+05:30`) } });
  }
  C = { orgId: orgC.id, raviId: ravi.id };

  const jwt = require('jsonwebtoken');
  tokenA = jwt.sign({ userId: A.adminId, orgId: A.orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  tokenC = jwt.sign({ userId: adminC.id, orgId: orgC.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  global.Date = FixedDate; // worker-performance counts back from "now"
  app = require('fastify')();
  app.register(require('../../src/routes/analytics'), { prefix: '/api' });
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

const PERIODS = [
  ['all history (no dates)', undefined, undefined],
  ['from and to', '2026-09-15', '2026-10-05'],
  ['from only', '2026-10-01', undefined],
  ['to only', undefined, '2026-09-20'],
  ['a period with no records', '2027-01-01', '2027-01-31']
];
const query = (from, to) => [from && `from=${from}`, to && `to=${to}`].filter(Boolean).join('&');

for (const [name, from, to] of PERIODS) {
  test(`locations and supervisors answer as before: ${name}`, { skip }, async () => {
    const locations = await get(tokenA, `/api/analytics/locations?${query(from, to)}`);
    assert.deepEqual(locations, json(await oldLocations(A.orgId, from, to)));
    const supervisors = await get(tokenA, `/api/analytics/supervisors?${query(from, to)}`);
    assert.deepEqual(supervisors, json(await oldSupervisors(A.orgId, from, to)));
    if (!from && !to) assert.ok(locations.some((l) => l.cleaningCount > 0) && locations.some((l) => l.schedule));
  });
}

for (const days of [14, 45, 30, 365]) {
  test(`worker performance answers as before: ${days} days`, { skip }, async () => {
    const answer = await get(tokenA, `/api/analytics/worker-performance${days === 30 ? '' : `?days=${days}`}`); // 30 = the default
    assert.deepEqual(answer, json(await oldWorkerPerformance(A.orgId, days)));
    assert.ok(answer.workers.some((w) => w.totalRecords > 0 && w.totalImages > 0));
  });
}

test('another hospital\'s records are never counted', { skip }, async () => {
  const total = await prisma.cleaningRecord.count({ where: { orgId: A.orgId } });
  const locations = await get(tokenA, '/api/analytics/locations');
  const supervisors = await get(tokenA, '/api/analytics/supervisors');
  assert.equal(locations.reduce((s, l) => s + l.cleaningCount, 0), total);
  assert.equal(supervisors.reduce((s, x) => s + x.recordCount, 0), total);
  const own = new Set((await prisma.location.findMany({ where: { orgId: A.orgId }, select: { id: true } })).map((l) => l.id));
  assert.ok(locations.every((l) => own.has(l.id)));
  // Hospital C's supervisor made 3 records that hospital B holds: they are not C's.
  const ravi = (await get(tokenC, '/api/analytics/supervisors')).find((s) => s.id === C.raviId);
  assert.equal(ravi.recordCount, 0);
});

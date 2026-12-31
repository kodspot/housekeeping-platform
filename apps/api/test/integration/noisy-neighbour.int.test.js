'use strict';

// Noisy neighbour (master plan Phase 1): one hospital firing heavy reports must not stop another
// hospital's work. Hospital A (a year of cleaning records over many rooms) sends 20 year-long
// /api/analytics/report requests at once. The heavy-report gate (src/lib/heavy-gate.js, bug S15)
// lets one of them run and answers the other 19 with 503 REPORT_BUSY and Retry-After; while A's
// report is still running, hospital B's dashboard (the first call admin-dashboard.html makes) and
// B's own report are answered.
// No wall-clock limits: the test checks who answered first, so a slow machine does not change it.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FROM = '2025-10-01';
const TO = '2026-09-30';
const ROOMS = 150;
const RECORDS = 30000;
const BURST = 20;

let prisma, app, tokenA, tokenB;
const inject = (token, url) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

async function hospital(label, tag, rooms, records) {
  const org = await prisma.organization.create({ data: { name: `${label} ${tag}`, slug: `nn-${label.toLowerCase()}-${tag}` } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `nn-adm-${label}-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `nn-sup-${label}-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const roomIds = Array.from({ length: rooms }, () => crypto.randomUUID());
  await prisma.location.createMany({ data: roomIds.map((id, i) => ({ id, orgId, name: `Room ${i}`, type: 'ROOM', qrCode: `NN${label}${tag}R${i}` })) });
  await prisma.cleaningSchedule.createMany({ data: roomIds.map((locationId) => ({ orgId, locationId, frequency: 'THRICE_DAILY', shifts: ['MORNING', 'AFTERNOON', 'EVENING'] })) });
  // Records and their crews are made in the database in one statement each (fast on a busy CI runner):
  // a record every few minutes from FROM to TO, rooms in turn, and each record cleaned by 3 of 12
  // workers, so the report's worker ranking also has real work to do in the database.
  const workerIds = Array.from({ length: 12 }, () => crypto.randomUUID());
  await prisma.worker.createMany({ data: workerIds.map((id, i) => ({ id, orgId, name: `Worker ${i}` })) });
  await prisma.$executeRaw`INSERT INTO "CleaningRecord" (id, "orgId", "locationId", "supervisorId", shift, status, "cleanedAt", "updatedAt")
    SELECT gen_random_uuid()::text, ${orgId}, (${roomIds}::text[])[1 + g % ${rooms}], ${sup.id},
           (ARRAY['MORNING', 'AFTERNOON', 'EVENING'])[1 + g % 3]::"Shift",
           (CASE WHEN g % 9 = 0 THEN 'FLAGGED' ELSE 'SUBMITTED' END)::"CleaningRecordStatus",
           ${FROM}::date + time '08:00' - interval '5 hours 30 minutes' + (g::float8 / ${records}) * (${TO}::date - ${FROM}::date) * interval '1 day',
           now()
      FROM generate_series(0, ${records} - 1) g`;
  await prisma.$executeRaw`INSERT INTO "_CleaningRecordToWorker" ("A", "B")
    SELECT cr.id, (${workerIds}::text[])[1 + (cr.k + i * 4) % 12]
      FROM (SELECT id, row_number() OVER () AS k FROM "CleaningRecord" WHERE "orgId" = ${orgId}) cr, generate_series(0, 2) i`;
  return require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomBytes(4).toString('hex');
  tokenA = await hospital('A', tag, ROOMS, RECORDS);
  tokenB = await hospital('B', tag, 3, 30);
  app = require('fastify')();
  app.register(require('../../src/routes/analytics'), { prefix: '/api' });
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('20 heavy reports from hospital A: one runs, 19 get REPORT_BUSY, and hospital B is answered meanwhile', { skip }, async () => {
  let aRunningDone = false;
  let refused = 0;
  let allRefused;
  const refusedNow = new Promise((resolve) => { allRefused = resolve; });
  const burst = Array.from({ length: BURST }, () => inject(tokenA, `/api/analytics/report?from=${FROM}&to=${TO}`).then((res) => {
    if (res.statusCode === 503 && ++refused === BURST - 1) allRefused();
    if (res.statusCode === 200) aRunningDone = true;
    return res;
  }));

  // The refusals come from the gate, before any report work, so they are all back while A's one
  // report is still being prepared.
  await Promise.race([refusedNow, Promise.all(burst)]);
  assert.equal(refused, BURST - 1, 'all but one of A\'s reports are refused at once');
  assert.equal(aRunningDone, false, 'A\'s report finished before its other requests were answered: seed more data');

  // Hospital B while A's report runs: its dashboard and its own report both answer.
  const [bDashboard, bReport] = await Promise.all([
    inject(tokenB, '/api/analytics/dashboard'),
    inject(tokenB, `/api/analytics/report?from=${FROM}&to=${TO}`)
  ]);
  assert.equal(bDashboard.statusCode, 200, bDashboard.body.slice(0, 300));
  assert.equal(bReport.statusCode, 200, bReport.body.slice(0, 300));
  assert.equal(bReport.json().summary.totalRecords, 30);
  assert.equal(aRunningDone, false, 'B was answered only after A\'s report finished');

  const answers = await Promise.all(burst);
  const ok = answers.filter((r) => r.statusCode === 200);
  const busy = answers.filter((r) => r.statusCode === 503);
  assert.equal(ok.length, 1);
  assert.equal(ok[0].json().summary.totalRecords, RECORDS);
  assert.equal(busy.length, BURST - 1);
  for (const r of busy) {
    assert.equal(r.json().code, 'REPORT_BUSY');
    assert.equal(r.headers['retry-after'], '3');
  }

  // The gate is free again once A's report is answered.
  const again = await inject(tokenA, `/api/analytics/report?from=${FROM}&to=${FROM}`);
  assert.equal(again.statusCode, 200);
});

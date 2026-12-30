'use strict';

// Owner review 29 Dec 2026, issue 6 (BUGS.md Q8): the dashboard's "Export PDF" now asks for the
// period. GET /api/reports/full takes from and to as before, and now has a longest period of 366
// days like the other reports (it had none: one request could ask for every year at once).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let A, B, prisma;
const report = (hospital, query) => inject({ method: 'GET', url: '/api/reports/full' + query, headers: { authorization: `Bearer ${hospital.tokens.ADMIN}` } });
const exportsOf = (orgId) => prisma.auditLog.findMany({ where: { orgId, action: 'full_report_exported' }, orderBy: { createdAt: 'asc' } });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
});
after(stopApp);

test('a period longer than 366 days is refused before any work, and not recorded as an export', { skip }, async () => {
  const res = await report(A, '?from=2025-11-28&to=2026-11-29'); // 367 days, both ends counted
  assert.equal(res.statusCode, 400, res.body.slice(0, 200));
  assert.equal(res.json().message, 'Choose a period of up to 366 days.');
  assert.equal((await report(A, '?from=2019-01-01&to=2026-11-29')).statusCode, 400);
  assert.equal((await report(A, '?from=2026-13-01&to=2026-13-02')).statusCode, 400, 'a date that does not exist');
  assert.deepEqual(await exportsOf(A.orgId), []);
});

test('the chosen period is the report\'s period: one day, and a full year', { skip }, async () => {
  const day = await report(A, '?from=2026-11-28&to=2026-11-28');
  assert.equal(day.statusCode, 200, day.body.slice(0, 200));
  assert.match(day.headers['content-type'], /application\/pdf/);
  assert.match(day.headers['content-disposition'], /organization-report-2026-11-28-to-2026-11-28\.pdf/);
  assert.equal(day.rawPayload.subarray(0, 5).toString(), '%PDF-');
  const year = await report(A, '?from=2025-11-29&to=2026-11-29'); // 366 days
  assert.equal(year.statusCode, 200, year.body.slice(0, 200));
  // Each export's history row is written after its answer has gone out: wait for both (X9;
  // on CI the second row was sometimes not there yet).
  let logged = [];
  for (let i = 0; i < 40 && logged.length < 2; i++) { logged = await exportsOf(A.orgId); if (logged.length < 2) await new Promise((r) => setTimeout(r, 50)); }
  assert.deepEqual(logged.map((l) => [l.newValue.from, l.newValue.to]), [['2026-11-28', '2026-11-28'], ['2025-11-29', '2026-11-29']]);
});

test('no dates: the last 30 days, as before', { skip }, async () => {
  const res = await report(B, '');
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.match(res.headers['content-disposition'], /organization-report-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.pdf/);
});

test('hospital wall: an export is recorded for the caller\'s hospital only', { skip }, async () => {
  // The history row is written after the answer has gone out, so give it a moment (this check
  // failed on CI now and then when it looked too early: BUGS.md X9).
  let logs = [];
  for (let i = 0; i < 40 && logs.length < 1; i++) { logs = await exportsOf(B.orgId); if (logs.length < 1) await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(logs.length, 1);
  assert.ok((await exportsOf(A.orgId)).every((l) => l.orgId === A.orgId));
  const sup = await inject({ method: 'GET', url: '/api/reports/full', headers: { authorization: `Bearer ${A.tokens.SUPERVISOR}` } });
  assert.equal(sup.statusCode, 403, 'a supervisor cannot export');
});

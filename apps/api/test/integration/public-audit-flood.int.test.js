'use strict';

// Bug S13: a public attendance request with a made-up room code wrote an audit row with no
// hospital, holding whatever code and browser text the caller sent. A script could fill the
// database every hospital shares. With no hospital identified there is nobody's audit log to
// write to: such refusals are a log line only.
//
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let app;
let prisma;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  app.register(require('../../src/routes/public'), { prefix: '/api' });
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('made-up room codes on the public attendance routes write no audit rows', { skip }, async () => {
  const since = new Date();
  const tag = 'S13' + Date.now().toString(36).toUpperCase();
  const requests = [
    { method: 'GET', url: `/api/public/attendance/workers?locationCode=${tag}${'Z'.repeat(40)}` }, // too long
    { method: 'GET', url: `/api/public/attendance/workers?locationCode=${tag.slice(0, 12)}` }, // no such room
  ];
  for (const r of requests) assert.ok([400, 404].includes((await app.inject(r)).statusCode));
  await new Promise((r) => setTimeout(r, 300)); // audit() does not wait for its write
  const rows = await prisma.auditLog.count({
    where: { orgId: null, action: { startsWith: 'public_attendance_' }, createdAt: { gte: since } }
  });
  assert.equal(rows, 0);
});

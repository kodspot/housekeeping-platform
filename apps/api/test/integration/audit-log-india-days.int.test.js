'use strict';

// Master audit M55: the audit log's date filter cut days at UTC midnight, so entries made between
// midnight and 05:30 India time showed under the previous day. A day is now the India day.
// Run with TZ=UTC and TZ=Asia/Kolkata: the server's clock zone must not matter.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, adminToken, otherToken;
const get = (url, token = adminToken) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const orgId = (await prisma.organization.create({ data: { name: 'Audit Day Hospital', slug: `auditday-${tag}` } })).id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `auditday-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const row = (action, at) => ({ orgId, actorType: 'ADMIN', action, createdAt: new Date(at) });
  await prisma.auditLog.createMany({ data: [
    row('m55_16_late', '2026-09-16T23:50:00+05:30'),
    row('m55_17_early', '2026-09-17T00:10:00+05:30'),
    row('m55_17_late', '2026-09-17T23:50:00+05:30'),
    row('m55_18_early', '2026-09-18T00:10:00+05:30')
  ] });
  const otherOrg = (await prisma.organization.create({ data: { name: 'Other', slug: `auditday-other-${tag}` } })).id;
  const otherAdmin = await prisma.user.create({ data: { orgId: otherOrg, name: 'Other', email: `auditday-other-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });

  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  otherToken = jwt.sign({ userId: otherAdmin.id, orgId: otherOrg, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('17 Sep shows the entries of 00:10 and 23:50 India time that day, and nothing of 16 or 18 Sep', { skip }, async () => {
  const res = await get('/api/audit-logs?from=2026-09-17&to=2026-09-17&search=m55_');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().logs.map((l) => l.action).sort(), ['m55_17_early', 'm55_17_late']);
});

test('a range 16-17 Sep ends at India midnight', { skip }, async () => {
  const res = await get('/api/audit-logs?from=2026-09-16&to=2026-09-17&search=m55_');
  assert.deepEqual(res.json().logs.map((l) => l.action).sort(), ['m55_16_late', 'm55_17_early', 'm55_17_late']);
});

test('another hospital does not see these entries (hospital wall)', { skip }, async () => {
  const res = await get('/api/audit-logs?from=2026-09-17&to=2026-09-17&search=m55_', otherToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().total, 0);
});

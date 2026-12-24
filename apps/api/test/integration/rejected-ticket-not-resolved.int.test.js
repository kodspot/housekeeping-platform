'use strict';

// Bug T6: a complaint the patient rejected (open again) still counted as resolved.
// Scenario: two patient complaints in a month. One is resolved and confirmed. The other was
// resolved, the patient answered "not fixed", and it is open again. NABH said 2 of 2 resolved
// (100%) while also listing 1 open; Analytics said 2 resolved.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token;
const get = async (url) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Rejects Hospital', slug: `rejects-${tag}` } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const room = await prisma.location.create({ data: { orgId, name: 'Room 1', type: 'ROOM', qrCode: `RJ-${tag}` } });
  const raised = new Date('2026-09-10T05:00:00Z');
  const fixed = new Date('2026-09-10T07:00:00Z');
  const base = { orgId, locationId: room.id, source: 'PUBLIC', createdAt: raised, resolvedAt: fixed };
  await prisma.ticket.create({ data: { ...base, title: 'Bad smell', status: 'CLOSED', reviewStatus: 'CONFIRMED' } });
  // The patient rejected the fix: public.js sets status OPEN and keeps resolvedAt.
  await prisma.ticket.create({ data: { ...base, title: 'Dirty floor', status: 'OPEN', reviewStatus: 'REJECTED', rejectionCount: 1 } });
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('NABH: a rejected complaint that is open again is not resolved', { skip }, async () => {
  const s = (await get('/api/nabh/preview?from=2026-09-01&to=2026-09-30')).summary;
  assert.equal(s.totalTickets, 2);
  assert.equal(s.openTickets, 1);
  assert.equal(s.resolvedTickets, 1);
  assert.equal(s.ticketResolutionRate, 50);
  assert.equal(s.mttrHours, 2, 'time to resolve comes from the resolved complaint only');
});

test('Analytics: a rejected complaint that is open again is not resolved', { skip }, async () => {
  const t = (await get('/api/analytics/report?from=2026-09-01&to=2026-09-30')).ticketStats;
  assert.equal(t.resolved, 1);
});

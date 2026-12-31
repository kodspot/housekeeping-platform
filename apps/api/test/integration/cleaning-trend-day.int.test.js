'use strict';

// BUGS.md R14: the daily cleaning trend (dashboard chart and PDF report) filed every
// cleaning done before 11:00 am India time under the previous day, because the stored UTC
// time was read as if it were India time. A cleaning belongs to the India day it was done on.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, orgId, token;
const istDay = (offset) => new Date(Date.now() + 5.5 * 3600000 + offset * 86400000).toISOString().slice(0, 10);
const YESTERDAY = istDay(-1);
const at = (hhmm) => new Date(`${YESTERDAY}T${hhmm}:00+05:30`);

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Trend Hospital', slug: `trend-${tag}` } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const room = await prisma.location.create({ data: { orgId, name: 'Room 1', type: 'ROOM', qrCode: `TR${tag.toUpperCase()}` } });
  // Yesterday in India: just after midnight, a morning round, mid-afternoon, late evening.
  for (const hhmm of ['00:20', '07:30', '10:00', '15:00', '23:40']) {
    await prisma.cleaningRecord.create({ data: { orgId, locationId: room.id, supervisorId: sup.id, cleanedAt: at(hhmm) } });
  }
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('dashboard trend: all five of yesterday\'s cleanings are on yesterday, none on the day before', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/analytics/cleaning-trend?days=7', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  const days = Object.fromEntries(res.json().trend.map((d) => [d.date, d.count]));
  assert.deepEqual([days[istDay(-2)], days[YESTERDAY], days[istDay(0)]], [0, 5, 0]);
});

test('PDF report trend: the same', { skip }, async () => {
  const data = await require('../../src/routes/reports').gatherReportData(orgId, new Date(`${istDay(-3)}T00:00:00+05:30`), new Date(`${istDay(0)}T23:59:59.999+05:30`));
  const rows = JSON.parse(JSON.stringify(data.trendRows)).map((r) => [String(r.date).slice(0, 10), r.count]);
  assert.deepEqual(rows, [[YESTERDAY, 5]]);
});

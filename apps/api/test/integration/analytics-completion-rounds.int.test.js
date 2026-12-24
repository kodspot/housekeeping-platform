'use strict';

// BUGS.md R5: the analytics report's completion % divided ALL cleaning records by the rounds
// required, so a second record in the same round, a record in a round the room is not
// scheduled for, or a record in a room with no schedule pushed it up, above 100% overall,
// and away from the NABH figure. Completion counts required rounds that were done.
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
const day = (ago) => new Date(Date.now() + 5.5 * 3600000 - ago * 86400000).toISOString().slice(0, 10);
const at = (ago, hhmm) => new Date(`${day(ago)}T${hhmm}:00+05:30`);

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Rounds Hospital', slug: `rounds-${tag}`, nabhEnabled: true } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const room = (name) => prisma.location.create({ data: { orgId, name, type: 'ROOM', qrCode: `RD${tag.toUpperCase()}${name.slice(-1)}` } });
  const scheduled = await room('Room A'); // Morning round every day
  const unscheduled = await room('Room B'); // no schedule
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: scheduled.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  const rec = (locationId, shift, when) => prisma.cleaningRecord.create({ data: { orgId, locationId, supervisorId: sup.id, shift, cleanedAt: when } });
  // Two days asked for (the day before yesterday and yesterday): 2 Morning rounds required.
  // Only the first day's Morning was done, twice, plus an Afternoon nobody asked for.
  await rec(scheduled.id, 'MORNING', at(2, '09:00'));
  await rec(scheduled.id, 'MORNING', at(2, '11:00'));
  await rec(scheduled.id, 'AFTERNOON', at(2, '15:00'));
  for (const h of ['09:00', '12:00', '16:00']) await rec(unscheduled.id, 'GENERAL', at(1, h));
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});
after(async () => { if (app) await app.close(); if (prisma) await prisma.$disconnect(); });

test('1 of 2 required rounds done is 50%, whatever else was recorded; the same as NABH', { skip }, async () => {
  const get = async (url) => { const r = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const report = await get(`/api/analytics/report?from=${day(2)}&to=${day(1)}`);
  const a = report.locationBreakdown.find((l) => l.name === 'Room A');
  assert.deepEqual([a.cleaned, a.done, a.expected, a.completionRate], [3, 1, 2, 50], 'Room A: 3 records, 1 required round done of 2');
  const b = report.locationBreakdown.find((l) => l.name === 'Room B');
  assert.deepEqual([b.cleaned, b.expected, b.hasSchedule], [3, 0, false], 'Room B: records but nothing required');
  assert.equal(report.summary.overallCompletionRate, 50, 'overall: 1 of 2, not 6 records over 2 rounds');
  const nabh = await get(`/api/nabh/preview?from=${day(2)}&to=${day(1)}`);
  assert.equal(nabh.summary.complianceRate, 50, 'NABH gives the same figure');
});

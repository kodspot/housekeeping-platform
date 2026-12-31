'use strict';

// Bug T1: a QR complaint the admin reopened closed itself within 30 minutes as "confirmed by
// the guest", and the patient's old review link could still close it.
// Scenario: a patient's complaint is resolved (the patient gets 30 minutes to confirm). The
// admin sees the photo, is not satisfied and sets the ticket back to Open. The review window
// of the old resolution kept running, so the next ticket-list load closed the ticket.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, orgId, room;
const call = (method, url, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
const resolvedComplaint = (reviewToken) => prisma.ticket.create({
  data: {
    orgId, locationId: room.id, title: 'Bad smell', source: 'PUBLIC', status: 'RESOLVED', resolvedAt: new Date(),
    reviewToken, reviewStatus: 'PENDING', reviewExpiresAt: new Date(Date.now() + 25 * 60 * 1000)
  }
});
// 31 minutes later: whatever review window is still stored has run out.
const halfAnHourLater = (id) => prisma.ticket.updateMany({ where: { id, reviewExpiresAt: { not: null } }, data: { reviewExpiresAt: new Date(Date.now() - 60 * 1000) } });
const listThenRead = async (id) => {
  assert.equal((await call('GET', '/api/tickets')).statusCode, 200);
  await new Promise((r) => setTimeout(r, 300)); // the auto-close runs beside the list
  return prisma.ticket.findUnique({ where: { id } });
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Reopen Hospital', slug: `reopen-${tag}` } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  room = await prisma.location.create({ data: { orgId, name: 'Room 1', type: 'ROOM', qrCode: `RO-${tag}` } });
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

test('a complaint the admin reopened is still open half an hour later, and the old review link is dead', { skip }, async () => {
  const link = crypto.randomBytes(32).toString('hex');
  const t = await resolvedComplaint(link);
  assert.equal((await call('PATCH', `/api/tickets/${t.id}`, { status: 'OPEN' })).statusCode, 200);
  await halfAnHourLater(t.id);
  const after = await listThenRead(t.id);
  assert.equal(after.status, 'OPEN');
  assert.equal(after.reviewToken, null, 'the patient cannot confirm a resolution the admin took back');
});

test('a resolved complaint nobody touched still closes itself after the review time, as before', { skip }, async () => {
  const t = await resolvedComplaint(crypto.randomBytes(32).toString('hex'));
  await halfAnHourLater(t.id);
  const after = await listThenRead(t.id);
  assert.equal(after.status, 'CLOSED');
  assert.equal(after.reviewStatus, 'CONFIRMED');
});

'use strict';

// Bug C13: PATCH /cleaning-records/:id/flag stored the admin's flag reason with no length
// limit. The page's box (admin-cleaning.html #flagReason) allows at most 500 characters, so
// the server now refuses a longer reason with 400 and leaves the record as it was. Records
// saved before keep working: an old flagged record with a longer reason can still be
// unflagged. Another hospital's admin is refused (404).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, orgId, supId, room, adminToken, otherToken;

const newRecord = (data = {}) => prisma.cleaningRecord.create({ data: { orgId, locationId: room.id, supervisorId: supId, ...data } });
const flag = (id, body, token = adminToken) => app.inject({
  method: 'PATCH', url: `/api/cleaning-records/${id}/flag`, payload: body, headers: { authorization: `Bearer ${token}` }
});

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Flag Hospital', slug: `c13-${tag}`, enabledModules: ['hk'] } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `c13-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `c13-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  supId = sup.id;
  room = await prisma.location.create({ data: { orgId, name: 'Ward 3', type: 'ROOM', qrCode: `C13${tag.toUpperCase()}` } });
  adminToken = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const org2 = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `c13-other-${tag}`, enabledModules: ['hk'] } });
  const admin2 = await prisma.user.create({ data: { orgId: org2.id, name: 'Admin B', email: `c13-other-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  otherToken = jwt.sign({ userId: admin2.id, orgId: org2.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('a flag reason of 501 characters is refused with 400 and the record is unchanged', { skip }, async () => {
  const rec = await newRecord();
  const res = await flag(rec.id, { reason: 'r'.repeat(501) });
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /500/);
  const now = await prisma.cleaningRecord.findUnique({ where: { id: rec.id } });
  assert.equal(now.status, 'SUBMITTED');
  assert.equal(now.flagReason, null);
});

test('500 characters (the page\'s limit) are saved as before', { skip }, async () => {
  const rec = await newRecord();
  const res = await flag(rec.id, { reason: '  ' + 'r'.repeat(500) + '  ' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'FLAGGED');
  assert.equal(res.json().flagReason.length, 500);
});

test('an old flagged record with a longer reason can still be unflagged', { skip }, async () => {
  const rec = await newRecord({ status: 'FLAGGED', flagReason: 'o'.repeat(800) });
  const res = await flag(rec.id, {});
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'SUBMITTED');
});

test('another hospital\'s admin cannot flag the record', { skip }, async () => {
  const rec = await newRecord();
  const res = await flag(rec.id, { reason: 'not yours' }, otherToken);
  assert.equal(res.statusCode, 404, res.body);
  assert.equal((await prisma.cleaningRecord.findUnique({ where: { id: rec.id } })).status, 'SUBMITTED');
});

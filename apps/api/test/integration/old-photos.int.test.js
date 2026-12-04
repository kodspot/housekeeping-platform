'use strict';

// Photos are kept now (decision 2026-12-05), so screens must show photos older than
// 30 days: the dashboard/analytics photo gallery and the supervisor's "My Work" page
// used to refuse any day before the last 30.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = 86400000;
const istDate = (daysAgo) => new Date(Date.now() + 5.5 * 3600000 - daysAgo * DAY).toISOString().slice(0, 10);
const OLD = istDate(60);

let prisma;
let app;
let adminToken;
let supervisorToken;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const orgId = crypto.randomUUID();
  const tag = orgId.slice(0, 8);
  await prisma.organization.create({ data: { id: orgId, name: 'Old Photos Org', slug: `old-photos-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const room = await prisma.location.create({ data: { orgId, name: 'Room 1', type: 'ROOM', qrCode: `old-photos-${tag}` } });
  const cleanedAt = new Date(`${OLD}T10:00:00+05:30`);
  await prisma.cleaningRecord.create({
    data: {
      orgId, locationId: room.id, supervisorId: sup.id, cleanedAt,
      images: { create: [{ imageUrl: `/images/uploads/${orgId}/old.webp`, createdAt: cleanedAt }] }
    }
  });

  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  supervisorToken = jwt.sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')();
  app.register(require('../../src/routes/analytics'), { prefix: '/api' });
  app.register(require('../../src/routes/cleaning'), { prefix: '/api' });
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

const get = (url, token) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

test('photo gallery shows a day 60 days ago', { skip }, async () => {
  const res = await get(`/api/analytics/cleaning-images?date=${OLD}`, adminToken);
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.records.length, 1, body.message || 'the 60-day-old record with its photo is returned');
  assert.equal(body.records[0].images.length, 1);
});

test('supervisor "My Work" shows a day 60 days ago', { skip }, async () => {
  const res = await get(`/api/my-day?date=${OLD}&days=1`, supervisorToken);
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.cleaning.count, 1, 'the 60-day-old cleaning record is listed');
  assert.notEqual(body.truncated, true);
});

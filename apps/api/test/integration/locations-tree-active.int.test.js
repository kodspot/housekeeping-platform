'use strict';

// BUGS.md C12: GET /locations?tree=true&active=true filtered only the buildings; switched-off
// floors and rooms still came back as children. Without active=true the answer stays as it was
// (switched-off ones included, so an admin can switch them back on).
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
const names = (nodes) => nodes.map((n) => n.name).sort();

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const T = tag.toUpperCase();
  const orgId = (await prisma.organization.create({ data: { name: 'Tree Hospital', slug: `tree-${tag}` } })).id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `tree-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const b = await prisma.location.create({ data: { orgId, name: 'Block A', type: 'BUILDING', qrCode: `TRB${T}` } });
  const f1 = await prisma.location.create({ data: { orgId, name: 'Floor 1', type: 'FLOOR', parentId: b.id, qrCode: `TRF1${T}` } });
  await prisma.location.create({ data: { orgId, name: 'Floor 2 (off)', type: 'FLOOR', parentId: b.id, isActive: false, qrCode: `TRF2${T}` } });
  await prisma.location.create({ data: { orgId, name: 'Room 101', type: 'ROOM', parentId: f1.id, qrCode: `TRR1${T}` } });
  await prisma.location.create({ data: { orgId, name: 'Room 102 (off)', type: 'ROOM', parentId: f1.id, isActive: false, qrCode: `TRR2${T}` } });
  await prisma.location.create({ data: { orgId, name: 'Block Z (off)', type: 'BUILDING', isActive: false, qrCode: `TRZ${T}` } });

  const otherOrg = (await prisma.organization.create({ data: { name: 'Other', slug: `tree-other-${tag}` } })).id;
  const otherAdmin = await prisma.user.create({ data: { orgId: otherOrg, name: 'Other', email: `tree-other-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });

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

test('tree with active=true leaves out switched-off floors and rooms', { skip }, async () => {
  const res = await get('/api/locations?tree=true&active=true');
  assert.equal(res.statusCode, 200, res.body);
  const roots = res.json();
  assert.deepEqual(names(roots), ['Block A']);
  assert.deepEqual(names(roots[0].children), ['Floor 1']);
  assert.deepEqual(names(roots[0].children[0].children), ['Room 101']);
});

test('tree without active keeps switched-off ones (admin can switch them back on)', { skip }, async () => {
  const roots = (await get('/api/locations?tree=true')).json();
  assert.deepEqual(names(roots), ['Block A', 'Block Z (off)']);
  const a = roots.find((r) => r.name === 'Block A');
  assert.deepEqual(names(a.children), ['Floor 1', 'Floor 2 (off)']);
  assert.deepEqual(names(a.children.find((f) => f.name === 'Floor 1').children), ['Room 101', 'Room 102 (off)']);
});

test('another hospital sees none of these (hospital wall)', { skip }, async () => {
  const res = await get('/api/locations?tree=true&active=true', otherToken);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), []);
});

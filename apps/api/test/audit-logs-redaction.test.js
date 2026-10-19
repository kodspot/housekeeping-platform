'use strict';

// The audit-log APIs must not return credentials stored by older api_error
// rows (full URLs with ?token=<JWT>). Real routes, auth and role checks;
// Prisma is stubbed. All tokens are fake.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiRkFLRSJ9.ZmFrZV9zaWduYXR1cmVfdmFsdWU';
const ORG = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const SUPER = '33333333-3333-4333-8333-333333333333';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const storedRow = () => ({
  id: 'a1', orgId: ORG, actorType: 'unknown', actorId: null, action: 'api_error', entityType: null, entityId: null,
  oldValue: null,
  newValue: { url: `/api/images/${ORG}/cleaning/f.webp?token=${FAKE_JWT}`, method: 'GET', error: `failed ${FAKE_JWT}`, code: 'ERR_STREAM_PREMATURE_CLOSE', statusCode: 200 },
  ipAddress: null, userAgent: null, deviceType: null, sessionId: null, createdAt: new Date('2026-10-19T04:20:00Z'),
  org: { name: 'Org' }
});

const users = {
  [ADMIN]: { id: ADMIN, orgId: ORG, role: 'ADMIN', isActive: true, name: 'Admin', email: 'admin@example.invalid', tokenInvalidBefore: null },
  [SUPER]: { id: SUPER, orgId: null, role: 'SUPER_ADMIN', isActive: true, name: 'Super', email: 'super@example.invalid', tokenInvalidBefore: null }
};
const fakePrisma = {
  user: { findUnique: async ({ where }) => users[where.id] || null, findMany: async () => [] },
  organization: { findUnique: async () => ({ status: 'ACTIVE', dataResetInProgress: false }) },
  loginSession: { updateMany: async () => ({ count: 0 }) },
  auditLog: { findMany: async () => [storedRow()], count: async () => 1 }
};
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const jwt = require('jsonwebtoken');
const Fastify = require('fastify');
let app;
const tokenFor = (id) => jwt.sign({ userId: id, orgId: users[id].orgId, role: users[id].role }, process.env.JWT_SECRET, { expiresIn: '1h' });

before(async () => {
  app = Fastify();
  app.register(require('../src/routes/audit-logs'), { prefix: '/api' });
  app.register(require('../src/routes/superadmin'), { prefix: '/api' });
  await app.ready();
});
after(async () => { await app.close(); });

test('org admin audit-log API redacts stored URLs and tokens', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/audit-logs', headers: { authorization: `Bearer ${tokenFor(ADMIN)}` } });
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes(FAKE_JWT));
  const row = res.json().logs[0];
  assert.equal(row.newValue.url, `/api/images/${ORG}/cleaning/f.webp?[REDACTED]`);
  assert.equal(row.newValue.error, 'failed [REDACTED]');
  assert.equal(row.newValue.method, 'GET');
});

test('super-admin audit-log API redacts stored URLs and tokens', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/superadmin/audit-logs', headers: { authorization: `Bearer ${tokenFor(SUPER)}` } });
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes(FAKE_JWT));
  const row = res.json().logs[0];
  assert.equal(row.newValue.url, `/api/images/${ORG}/cleaning/f.webp?[REDACTED]`);
  assert.equal(row.orgName, 'Org');
});

test('role checks are unchanged', async () => {
  const noAuth = await app.inject({ method: 'GET', url: '/api/audit-logs' });
  assert.equal(noAuth.statusCode, 401);
  const adminOnSuper = await app.inject({ method: 'GET', url: '/api/superadmin/audit-logs', headers: { authorization: `Bearer ${tokenFor(ADMIN)}` } });
  assert.equal(adminOnSuper.statusCode, 403);
});

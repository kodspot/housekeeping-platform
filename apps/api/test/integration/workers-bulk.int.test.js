'use strict';

// Master audit M44 (day-1 onboarding): workers could only be added one at a time. POST
// /workers/bulk adds a list (name, optional employee ID and phone) with an optional work shift for
// all, with the same checks as a single add, all or nothing.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, orgId, shift, otherShift, adminToken, supToken;
const bulk = (body, token = adminToken) => app.inject({ method: 'POST', url: '/api/workers/bulk', payload: body, headers: { authorization: `Bearer ${token}` } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  orgId = (await prisma.organization.create({ data: { name: 'Bulk Staff Hospital', slug: `bulkw-${tag}` } })).id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `bulkw-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `bulkw-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  shift = await prisma.workShift.create({ data: { orgId, name: `Day ${tag}`, startHour: 9, endHour: 17 } });
  await prisma.worker.create({ data: { orgId, name: 'Asha Existing', employeeId: 'EMP-001' } });
  const otherOrg = (await prisma.organization.create({ data: { name: 'Other', slug: `bulkw-other-${tag}` } })).id;
  otherShift = await prisma.workShift.create({ data: { orgId: otherOrg, name: `Their Shift ${tag}`, startHour: 9, endHour: 17 } });
  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  supToken = jwt.sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('40 workers are added in one go, with the chosen work shift', { skip }, async () => {
  const workers = Array.from({ length: 40 }, (_, i) => ({ name: `Worker ${i + 1}`, employeeId: `EMP-${100 + i}`, phone: i % 2 ? '9000000000' : undefined }));
  const res = await bulk({ workShiftId: shift.id, workers });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().count, 40);
  const saved = await prisma.worker.findMany({ where: { orgId, name: { startsWith: 'Worker ' } }, select: { workShiftId: true, employeeId: true, type: true } });
  assert.equal(saved.length, 40);
  assert.ok(saved.every((w) => w.workShiftId === shift.id && w.type === 'WORKER'));
  assert.equal(await prisma.auditLog.count({ where: { orgId, action: 'worker_bulk_created' } }), 1);
});

test('a name or employee ID already in use: nothing is added', { skip }, async () => {
  const before = await prisma.worker.count({ where: { orgId } });
  assert.equal((await bulk({ workers: [{ name: 'New One' }, { name: 'Asha Existing' }] })).statusCode, 409);
  assert.equal((await bulk({ workers: [{ name: 'New Two', employeeId: 'EMP-001' }] })).statusCode, 409);
  assert.equal(await prisma.worker.count({ where: { orgId } }), before);
});

test('the same name or employee ID twice in the list is refused', { skip }, async () => {
  assert.equal((await bulk({ workers: [{ name: 'Ravi' }, { name: 'ravi ' }] })).statusCode, 400);
  assert.equal((await bulk({ workers: [{ name: 'A1', employeeId: 'X-1' }, { name: 'A2', employeeId: 'X-1' }] })).statusCode, 400);
});

test('another hospital\'s work shift is refused (hospital wall); supervisors cannot add; 501 is too many', { skip }, async () => {
  assert.equal((await bulk({ workShiftId: otherShift.id, workers: [{ name: 'Sneaky' }] })).statusCode, 400);
  assert.equal((await bulk({ workers: [{ name: 'By Sup' }] }, supToken)).statusCode, 403);
  assert.equal((await bulk({ workers: Array.from({ length: 501 }, (_, i) => ({ name: 'W' + i })) })).statusCode, 400);
});

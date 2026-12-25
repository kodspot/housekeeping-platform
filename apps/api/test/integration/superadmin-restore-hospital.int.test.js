'use strict';

// "Delete" on the super admin panel only switches a hospital off and hides it (status DELETED;
// purgeAfter is read by nothing, so nothing is ever purged). The page promised a purge after
// 30 days, and the hospital could not be brought back: the edit route answered 404 for a
// deleted hospital. Naming a status (ACTIVE or SUSPENDED) now restores it.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, seedHospital, snapshot, changedTables, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A, B, owner;
const as = (token, method, url, payload) => inject({ method, url, ...(payload ? { payload } : {}), headers: { authorization: `Bearer ${token}` } });
const orgA = () => prisma.organization.findUnique({ where: { id: A.orgId }, select: { status: true, deletedAt: true, purgeAfter: true } });
const adminOfA = () => as(A.tokens.ADMIN, 'GET', '/api/workers');

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
  const su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(stopApp);

test('a deleted hospital is switched off, and restoring it brings it back with all its data', { skip }, async () => {
  const rowsBefore = await snapshot(A.orgId);
  assert.equal((await adminOfA()).statusCode, 200);

  assert.equal((await as(owner, 'DELETE', `/api/superadmin/organizations/${A.orgId}`)).statusCode, 200);
  assert.equal((await orgA()).status, 'DELETED');
  assert.equal((await adminOfA()).statusCode, 403, 'its staff are refused while it is deleted');

  // Only the super admin restores, and only by naming a status: another hospital's admin is refused,
  // and an edit that names no status still finds no hospital.
  assert.equal((await as(B.tokens.ADMIN, 'PATCH', `/api/superadmin/organizations/${A.orgId}`, { status: 'ACTIVE' })).statusCode, 403);
  assert.equal((await as(owner, 'PATCH', `/api/superadmin/organizations/${A.orgId}`, { name: 'Renamed while deleted' })).statusCode, 404);
  assert.equal((await orgA()).status, 'DELETED');

  const restored = await as(owner, 'PATCH', `/api/superadmin/organizations/${A.orgId}`, { status: 'SUSPENDED' });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual(await orgA(), { status: 'SUSPENDED', deletedAt: null, purgeAfter: null });
  assert.equal((await adminOfA()).statusCode, 403, 'still switched off until set active');

  assert.equal((await as(owner, 'PATCH', `/api/superadmin/organizations/${A.orgId}`, { status: 'ACTIVE' })).statusCode, 200);
  assert.equal((await adminOfA()).statusCode, 200, 'its staff work again');
  assert.deepEqual(changedTables(rowsBefore, await snapshot(A.orgId)), ['organization'], 'only the hospital row changed');
});

test('a deleted hospital can also be restored straight to active', { skip }, async () => {
  assert.equal((await as(owner, 'DELETE', `/api/superadmin/organizations/${A.orgId}`)).statusCode, 200);
  const res = await as(owner, 'PATCH', `/api/superadmin/organizations/${A.orgId}`, { status: 'ACTIVE' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await orgA(), { status: 'ACTIVE', deletedAt: null, purgeAfter: null });
  assert.equal((await adminOfA()).statusCode, 200);
});

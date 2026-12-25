'use strict';

// The super admin's user-edit API applied isActive and orgId to any user, the owner's own
// super admin row included. Switched off, the owner is locked out for good: sign-in with the
// key looks for an active super admin (routes/auth.js) and bootstrap refuses once one exists.
// Tied to a hospital, every owner request is refused whenever that hospital is not active.
// The route has no role field, so it never changes anyone's role.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A, su, owner;
const patch = (id, payload) => inject({ method: 'PATCH', url: `/api/superadmin/users/${id}`, payload, headers: { authorization: `Bearer ${owner}` } });
const ownerRow = () => prisma.user.findUnique({ where: { id: su.id }, select: { isActive: true, orgId: true, role: true } });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
// Each test starts from this test's own owner row as it was (a change let through is undone).
afterEach(async () => { if (!skip) await prisma.user.update({ where: { id: su.id }, data: { isActive: true, orgId: null } }); });
after(stopApp);

test('the owner\'s own row cannot be switched off', { skip }, async () => {
  const res = await patch(su.id, { isActive: false });
  assert.equal(res.statusCode, 400, res.body);
  assert.deepEqual(await ownerRow(), { isActive: true, orgId: null, role: 'SUPER_ADMIN' });
});

test('the owner\'s own row cannot be tied to a hospital', { skip }, async () => {
  const res = await patch(su.id, { orgId: A.orgId, confirmTransfer: true });
  assert.equal(res.statusCode, 400, res.body);
  assert.deepEqual(await ownerRow(), { isActive: true, orgId: null, role: 'SUPER_ADMIN' });
});

test('the owner\'s name still changes, a role sent along changes nothing, and other users are switched off as before', { skip }, async () => {
  const renamed = await patch(su.id, { name: 'Owner Renamed', role: 'ADMIN', isActive: true });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.deepEqual({ name: renamed.json().name, ...(await ownerRow()) }, { name: 'Owner Renamed', isActive: true, orgId: null, role: 'SUPER_ADMIN' });

  const admin = await prisma.user.findFirst({ where: { orgId: A.orgId, role: 'ADMIN' } });
  const off = await patch(admin.id, { isActive: false });
  assert.equal(off.statusCode, 200, off.body);
  assert.equal((await prisma.user.findUnique({ where: { id: admin.id } })).isActive, false);
  await patch(admin.id, { isActive: true });
});

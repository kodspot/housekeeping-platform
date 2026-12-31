'use strict';

// BUGS.md S3: the super admin's "Edit user" form always sent a hospital. When the user's own
// hospital was missing from the dropdown (suspended, or filtered out) the first hospital in
// the list was sent, and the server silently moved the user there. A supervisor moved this
// way also lost their attendance (their staff record stays in the old hospital).
// A move now has to be asked for explicitly, and supervisors are not moved at all.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A, B, owner, adminId;
const patch = (id, payload) => inject({ method: 'PATCH', url: `/api/superadmin/users/${id}`, payload, headers: { authorization: `Bearer ${owner}` } });
const orgOf = async (id) => (await prisma.user.findUnique({ where: { id }, select: { orgId: true } })).orgId;

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
  const tag = crypto.randomUUID().slice(0, 8);
  const su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  adminId = (await prisma.user.findFirst({ where: { orgId: A.orgId, role: 'ADMIN' } })).id;
});
after(stopApp);

test('saving a user with their own hospital changes nothing about the hospital', { skip }, async () => {
  const res = await patch(adminId, { name: 'Renamed Admin', orgId: A.orgId });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await orgOf(adminId), A.orgId);
});

test('another hospital in the form does not move the user unless the move is asked for', { skip }, async () => {
  const res = await patch(adminId, { name: 'Renamed Again', orgId: B.orgId });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().code, 'CONFIRM_TRANSFER');
  assert.equal(await orgOf(adminId), A.orgId, 'not moved');
});

test('an admin is moved when the move is confirmed', { skip }, async () => {
  const res = await patch(adminId, { orgId: B.orgId, confirmTransfer: true });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await orgOf(adminId), B.orgId);
  await patch(adminId, { orgId: A.orgId, confirmTransfer: true });
});

test('a supervisor is never moved: their staff record and attendance belong to the hospital', { skip }, async () => {
  const res = await patch(A.ids.supUser, { orgId: B.orgId, confirmTransfer: true });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().code, 'SUPERVISOR_NOT_MOVED');
  assert.equal(await orgOf(A.ids.supUser), A.orgId);
});

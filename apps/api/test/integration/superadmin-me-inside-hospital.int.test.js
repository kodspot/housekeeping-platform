'use strict';

// Review 28 Dec 2026 (superadmin-attendance-mode-always-basic, admin-setup-superadmin-posters):
// inside a hospital the super admin's /auth/me had org null, so the pages read attendance mode
// "basic" and modules ["hk"] for every hospital: an Advanced hospital's QR print gave
// "Supervisors only, not for worker attendance" floor posters, and nursing sections were hidden.
// /auth/me now gives the super admin the hospital it entered (X-Org-Id), as it gives its admin.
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

let A, B, ownerToken;
const me = (token, orgId) => inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}`, ...(orgId ? { 'x-org-id': orgId } : {}) } });

before(async () => {
  if (skip) return;
  await startApp();
  const { prisma } = require('../../src/lib/prisma');
  A = await seedHospital('A');
  B = await seedHospital('B');
  await prisma.organization.update({ where: { id: A.orgId }, data: { attendanceMode: 'advanced', enabledModules: ['hk', 'nursing'], logoUrl: `/images/uploads/${A.orgId}/logo.webp` } });
  await prisma.organization.update({ where: { id: B.orgId }, data: { attendanceMode: 'off', enabledModules: ['hk'] } });
  const owner = await prisma.user.create({ data: { name: 'Owner', email: `me-owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  ownerToken = require('jsonwebtoken').sign({ userId: owner.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(stopApp);

test('super admin inside a hospital: /auth/me gives that hospital, in the same shape as for its admin', { skip }, async () => {
  const owner = (await me(ownerToken, A.orgId)).json();
  const admin = (await me(A.tokens.ADMIN)).json();
  assert.equal(owner.role, 'SUPER_ADMIN');
  assert.equal(owner.org.attendanceMode, 'advanced');
  assert.deepEqual(owner.org.enabledModules, ['hk', 'nursing']);
  assert.deepEqual(owner.org, admin.org);
  assert.equal(owner.orgId, null, 'the account itself still belongs to no hospital');
  assert.equal((await me(ownerToken, B.orgId)).json().org.attendanceMode, 'off');
});

test('super admin on the dashboard (no hospital entered): org stays null', { skip }, async () => {
  const res = await me(ownerToken);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().org, null);
});

// (owner review 29 Dec 2026: a request naming another hospital is refused, no longer served from the sign-in's own hospital)
test('hospital wall: an admin asking with another hospital\'s X-Org-Id gets nothing of it', { skip }, async () => {
  const res = await me(A.tokens.ADMIN, B.orgId);
  assert.equal(res.statusCode, 403, res.body);
  assert.ok(!res.body.includes(B.orgId), 'nothing of hospital B');
  assert.ok(!(await me(B.tokens.SUPERVISOR, A.orgId)).body.includes(A.orgId), 'nothing of hospital A');
  assert.equal((await me(A.tokens.ADMIN)).json().org.id, A.orgId, 'its own hospital, as before');
});

'use strict';

// Master plan M35 (Phase 4.4). The owner types every hospital admin's password and nothing made the
// admin choose their own. A user whose password was set by the super admin (new admin or
// supervisor, or a reset) now has mustChangePassword: the login answer says so, and until the user
// changes it, every signed-in API except me / change password / logout answers 403
// PASSWORD_CHANGE_REQUIRED. Users already there are unaffected (default false).
//
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const START = 'Start12345';
const MINE = 'MyOwn12345';
let prisma, A, B, owner, slugA, slugB;
const bearer = (t) => ({ authorization: `Bearer ${t}` });
const asOwner = (method, url, payload) => inject({ method, url, payload, headers: bearer(owner) });
const flag = async (id) => (await prisma.user.findUnique({ where: { id }, select: { mustChangePassword: true } })).mustChangePassword;
const ip = () => `203.0.113.${1 + Math.floor(Math.random() * 250)}`;
const login = (email, password, orgSlug) => inject({ method: 'POST', url: '/api/auth/login', payload: { email, password, orgSlug }, remoteAddress: ip() });
const someApi = (t) => inject({ method: 'GET', url: '/api/notifications/unread-count', headers: bearer(t) });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
  slugA = (await prisma.organization.findUnique({ where: { id: A.orgId } })).slug;
  slugB = (await prisma.organization.findUnique({ where: { id: B.orgId } })).slug;
  const tag = crypto.randomUUID().slice(0, 8);
  const su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(stopApp);

const newEmail = (who) => `${who}-${crypto.randomUUID().slice(0, 8)}@example.invalid`;

for (const [role, path] of [['ADMIN', 'admins'], ['SUPERVISOR', 'supervisors']]) {
  test(`${role} made by the super admin must choose a password first; then works normally`, { skip }, async () => {
    const email = newEmail(role.toLowerCase());
    const made = await asOwner('POST', `/api/superadmin/organizations/${A.orgId}/${path}`, { name: 'New ' + role, email, password: START });
    assert.equal(made.statusCode, 200, made.body);
    assert.equal(await flag(made.json().id), true);

    const res = await login(email, START, slugA);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().user.mustChangePassword, true, 'the login answer says so');
    const t1 = res.json().token;

    const refused = await someApi(t1);
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().code, 'PASSWORD_CHANGE_REQUIRED');
    const photo = await inject({ method: 'GET', url: `/api/images/uploads/${A.orgId}/x.webp?token=${t1}` });
    assert.equal(photo.statusCode, 403, 'photos too');
    assert.equal(photo.json().code, 'PASSWORD_CHANGE_REQUIRED');

    const me = await inject({ method: 'GET', url: '/api/auth/me', headers: bearer(t1) });
    assert.equal(me.statusCode, 200, 'me stays open');
    assert.equal(me.json().mustChangePassword, true);

    const changed = await inject({ method: 'PATCH', url: '/api/auth/password', headers: bearer(t1), payload: { currentPassword: START, newPassword: MINE } });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal(await flag(made.json().id), false, 'cleared by the user\'s own change');
    assert.equal((await someApi(changed.json().token)).statusCode, 200, 'works normally with the new login');

    const again = await login(email, MINE, slugA);
    assert.equal(again.json().user.mustChangePassword, false);
    assert.equal((await inject({ method: 'POST', url: '/api/auth/logout', headers: bearer(again.json().token) })).statusCode, 200);
  });
}

test('logout stays open while a change is required', { skip }, async () => {
  const email = newEmail('lo');
  await asOwner('POST', `/api/superadmin/organizations/${A.orgId}/admins`, { name: 'Logout Admin', email, password: START });
  const t = (await login(email, START, slugA)).json().token;
  assert.equal((await inject({ method: 'POST', url: '/api/auth/logout', headers: bearer(t) })).statusCode, 200);
});

test('a reset by the super admin sets it again; users already there are unaffected', { skip }, async () => {
  const adminA = await prisma.user.findFirst({ where: { orgId: A.orgId, role: 'ADMIN' }, orderBy: { createdAt: 'asc' } });
  assert.equal(await flag(adminA.id), false, 'default for users already there');
  assert.equal((await someApi(A.tokens.ADMIN)).statusCode, 200, 'their logins keep working');

  const reset = await asOwner('PATCH', `/api/superadmin/users/${A.ids.supUser}/password`, { password: START });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal(await flag(A.ids.supUser), true);
  assert.equal(await flag(adminA.id), false, 'no one else touched');
});

test('another hospital: an admin cannot reset (or flag) a user through the super admin route', { skip }, async () => {
  const adminB = await prisma.user.findFirst({ where: { orgId: B.orgId, role: 'ADMIN' }, orderBy: { createdAt: 'asc' } });
  const res = await inject({ method: 'PATCH', url: `/api/superadmin/users/${adminB.id}/password`, headers: bearer(A.tokens.ADMIN), payload: { password: START } });
  assert.equal(res.statusCode, 403);
  assert.equal(await flag(adminB.id), false);
  const make = await inject({ method: 'POST', url: `/api/superadmin/organizations/${B.orgId}/admins`, headers: bearer(A.tokens.ADMIN), payload: { name: 'X', email: newEmail('x'), password: START } });
  assert.equal(make.statusCode, 403);
});

test('a flagged user of one hospital reaches nothing of another, and nothing of their own', { skip }, async () => {
  const email = newEmail('wall');
  await asOwner('POST', `/api/superadmin/organizations/${B.orgId}/admins`, { name: 'Wall Admin', email, password: START });
  const t = (await login(email, START, slugB)).json().token;
  for (const url of [`/api/tickets/${A.ids.ticket}`, `/api/tickets/${B.ids.ticket}`, '/api/supervisors']) {
    const res = await inject({ method: 'GET', url, headers: bearer(t) });
    assert.equal(res.statusCode, 403, url);
    assert.equal(res.json().code, 'PASSWORD_CHANGE_REQUIRED', url);
  }
});

test('a wrong current password does not clear it', { skip }, async () => {
  const email = newEmail('wrong');
  const made = await asOwner('POST', `/api/superadmin/organizations/${A.orgId}/admins`, { name: 'Wrong Admin', email, password: START });
  const t = (await login(email, START, slugA)).json().token;
  const res = await inject({ method: 'PATCH', url: '/api/auth/password', headers: bearer(t), payload: { currentPassword: 'Nope12345', newPassword: MINE } });
  assert.equal(res.statusCode, 400);
  assert.equal(await flag(made.json().id), true);
});

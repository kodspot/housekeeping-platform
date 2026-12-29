'use strict';

// Owner review 29 Dec 2026 (BUGS.md Q1, Q3, Q16): what the server does with a sign-in.
// - A page says which hospital it was opened for (X-Org-Id, the super admin's "Enter"). A request
//   whose hospital does not match its sign-in is refused.
// - Sign-out is completed on the server: that sign-in ends, and older ones of the account; a
//   newer sign-in on another device stays.
// - A super admin sign-in with no hospital chosen is served only on the super admin's own paths.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { startApp, stopApp, seedHospital, snapshot, changedTables, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let A, B, prisma, owner, ownerToken;
const as = (token, extra = {}) => ({ authorization: `Bearer ${token}`, ...extra });
const tokenFor = (user, iat) => jwt.sign({ userId: user.id, orgId: user.orgId, role: user.role, ...(iat ? { iat } : {}) }, process.env.JWT_SECRET, { expiresIn: '24h' });
const seconds = () => Math.floor(Date.now() / 1000);

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
  owner = await prisma.user.create({ data: { name: 'Owner', email: `walls-owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  ownerToken = tokenFor(owner);
});
after(stopApp);

test('a hospital sign-in sent from a page of another hospital is refused, and nothing is saved', { skip }, async () => {
  const beforeA = await snapshot(A.orgId);
  const beforeB = await snapshot(B.orgId);
  for (const role of ['ADMIN', 'SUPERVISOR']) {
    const read = await inject({ method: 'GET', url: '/api/auth/me', headers: as(B.tokens[role], { 'x-org-id': A.orgId }) });
    assert.equal(read.statusCode, 403, role + ' ' + read.body);
    assert.equal(read.json().code, 'OTHER_HOSPITAL');
    assert.ok(!read.body.includes(A.orgId) && !read.body.includes(B.orgId), 'no hospital named in the refusal');
  }
  const write = await inject({ method: 'POST', url: '/api/workers', headers: as(B.tokens.ADMIN, { 'x-org-id': A.orgId }), payload: { name: 'Typed on a page showing hospital A' } });
  assert.equal(write.statusCode, 403, write.body);
  assert.deepEqual(changedTables(beforeA, await snapshot(A.orgId)), []);
  assert.deepEqual(changedTables(beforeB, await snapshot(B.orgId)), []);
});

test('its own hospital\'s header, or none, is served as before', { skip }, async () => {
  for (const headers of [as(B.tokens.ADMIN), as(B.tokens.ADMIN, { 'x-org-id': B.orgId })]) {
    const res = await inject({ method: 'GET', url: '/api/auth/me', headers });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().org.id, B.orgId);
  }
});

test('signing out ends that sign-in on the server; a newer sign-in of the account stays', { skip }, async () => {
  const admin = await prisma.user.findFirst({ where: { orgId: A.orgId, role: 'ADMIN' } });
  const older = tokenFor(admin, seconds() - 120);
  const signedOut = tokenFor(admin, seconds() - 60); // the sign-in that signs out
  const newer = tokenFor(admin, seconds() - 10); // another device, signed in later
  const me = (token) => inject({ method: 'GET', url: '/api/auth/me', headers: as(token) });
  assert.equal((await me(signedOut)).statusCode, 200);
  const out = await inject({ method: 'POST', url: '/api/auth/logout', headers: as(signedOut) });
  assert.equal(out.statusCode, 200, out.body);
  assert.equal((await me(signedOut)).statusCode, 401, 'the signed-out sign-in is over');
  assert.equal((await me(older)).statusCode, 401, 'so is an older one of the same account');
  assert.equal((await me(newer)).statusCode, 200, 'a newer sign-in stays');
  // A sign-out that arrives late (slow network) never ends a sign-in made after it.
  await inject({ method: 'POST', url: '/api/auth/logout', headers: as(newer) });
  const again = tokenFor(admin, seconds());
  assert.equal((await me(again)).statusCode, 200);
  // An older sign-out never brings a later one back.
  const mark = (await prisma.user.findUnique({ where: { id: admin.id } })).tokenInvalidBefore;
  await inject({ method: 'POST', url: '/api/auth/logout', headers: as(tokenFor(admin, seconds() + 1)) });
  await prisma.user.update({ where: { id: admin.id }, data: { tokenInvalidBefore: mark } });
  assert.equal((await inject({ method: 'GET', url: '/api/auth/me', headers: as(B.tokens.ADMIN) })).statusCode, 200, 'another hospital\'s sign-ins are untouched');
});

test('the super admin\'s sign-out ends its sign-in on the server too', { skip }, async () => {
  const signIn = tokenFor(owner, seconds() - 30);
  assert.equal((await inject({ method: 'GET', url: '/api/superadmin/analytics', headers: as(signIn) })).statusCode, 200);
  await inject({ method: 'POST', url: '/api/auth/logout', headers: as(signIn) });
  assert.equal((await inject({ method: 'GET', url: '/api/superadmin/analytics', headers: as(signIn) })).statusCode, 401);
  assert.equal((await inject({ method: 'GET', url: '/api/superadmin/analytics', headers: as(signIn, { 'x-org-id': A.orgId }) })).statusCode, 401);
  ownerToken = tokenFor(owner, seconds() + 1);
});

// Every path that needs a sign-in, called as the super admin with no hospital chosen.
// Photos are opened by the token in their address (routes/images.js checks the hospital itself);
// the password re-ask is about the person, not a hospital.
const OWN_PATHS = /^\/api\/(superadmin\/|auth\/|images\/|settings\/confirm-password$)/;
const fill = (url) => url.replace(/:[A-Za-z]+/g, crypto.randomUUID()).replace(/\*$/, 'x');

test('a super admin sign-in with no hospital chosen is served only on the super admin\'s own paths', { skip }, async () => {
  const beforeA = await snapshot(A.orgId);
  const routes = fs.readFileSync(path.join(__dirname, '..', 'routes.snapshot.txt'), 'utf8').split(/\r?\n/)
    .map((l) => l.split(' ')).filter(([m, url]) => m && url && url.startsWith('/api/') && !OWN_PATHS.test(url));
  const wrong = [];
  let checked = 0;
  for (const [method, url] of routes) {
    const body = method === 'GET' || method === 'DELETE' ? {} : { payload: {} };
    const open = await inject({ method, url: fill(url), ...body });
    if (open.statusCode !== 401) continue; // needs no sign-in: public, or its own kind of pass
    checked++;
    const res = await inject({ method, url: fill(url), headers: as(ownerToken), ...body });
    if (res.statusCode !== 400 || res.json().error !== 'Choose a hospital first') wrong.push(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 80)}`);
  }
  assert.ok(checked > 150, `signed-in paths checked: ${checked}`);
  assert.deepEqual(wrong, []);
  assert.deepEqual(changedTables(beforeA, await snapshot(A.orgId)), []);
});

test('inside a hospital (X-Org-Id) the super admin is served as before; a hospital that is not active is said so', { skip }, async () => {
  const inside = await inject({ method: 'GET', url: '/api/workers', headers: as(ownerToken, { 'x-org-id': A.orgId }) });
  assert.equal(inside.statusCode, 200, inside.body);
  const own = await inject({ method: 'GET', url: '/api/auth/me', headers: as(ownerToken) });
  assert.equal(own.statusCode, 200, own.body);
  await prisma.organization.update({ where: { id: B.orgId }, data: { status: 'SUSPENDED' } });
  const suspended = await inject({ method: 'GET', url: '/api/workers', headers: as(ownerToken, { 'x-org-id': B.orgId }) });
  await prisma.organization.update({ where: { id: B.orgId }, data: { status: 'ACTIVE' } });
  assert.equal(suspended.statusCode, 400, suspended.body);
  assert.equal(suspended.json().error, 'This hospital is not active');
});

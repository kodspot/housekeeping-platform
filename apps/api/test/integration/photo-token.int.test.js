'use strict';

// Master audit M32: every photo address carried the user's full 24-hour sign-in (?token=), so a
// copied photo link handed over the whole session. Photos now get a photo token (from the
// sign-in answer and /auth/me) that opens only that hospital's photos for a few hours. Pages
// cached on phones still send the full sign-in, which keeps opening photos (rule 6).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, jwt, A, B, photoA, photoB, photoToken;
const open = (src, token) => inject({ method: 'GET', url: `/api${src}?token=${encodeURIComponent(token)}` });
const me = (token) => inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  jwt = require('jsonwebtoken');
  A = await seedHospital('A');
  B = await seedHospital('B');
  const { uploadToR2 } = require('../../src/lib/r2');
  const jpeg = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  photoA = await uploadToR2(jpeg, 'image/jpeg', A.orgId);
  photoB = await uploadToR2(jpeg, 'image/jpeg', B.orgId);
  const res = await me(A.tokens.SUPERVISOR);
  assert.equal(res.statusCode, 200, res.body);
  photoToken = res.json().photoToken;
});
after(stopApp);

test('/auth/me gives a photo token that lives a few hours, not the sign-in', { skip }, async () => {
  const body = (await me(A.tokens.SUPERVISOR)).json();
  assert.equal(typeof body.photoToken, 'string');
  assert.notEqual(body.photoToken, A.tokens.SUPERVISOR);
  assert.ok(body.photoTokenExpiresIn > 0 && body.photoTokenExpiresIn <= 12 * 3600, String(body.photoTokenExpiresIn));
  assert.equal(body.name.includes('Sup'), true, 'the answer keeps its fields');
});

test('a photo token opens its hospital\'s photo', { skip }, async () => {
  const res = await open(photoA, photoToken);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.match(res.headers['content-type'], /^image\//);
});

test('a photo token is refused by every other API', { skip }, async () => {
  for (const url of ['/api/auth/me', '/api/tickets', '/api/notifications/unread-count', '/api/workers', '/api/settings', '/api/analytics/dashboard']) {
    const res = await inject({ method: 'GET', url, headers: { authorization: `Bearer ${photoToken}` } });
    assert.equal(res.statusCode, 401, `${url}: ${res.statusCode} ${res.body.slice(0, 120)}`);
  }
  const logout = await inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${photoToken}` } });
  assert.equal(logout.statusCode, 401);
});

test('a photo token is refused for another hospital\'s photo', { skip }, async () => {
  const res = await open(photoB, photoToken);
  assert.equal(res.statusCode, 403);
});

test('a photo token stops working when the login ends (password change, forced logout), the user is switched off or the hospital suspended', { skip }, async () => {
  await prisma.user.update({ where: { id: A.ids.supUser }, data: { tokenInvalidBefore: new Date(Date.now() + 60000) } });
  try { assert.equal((await open(photoA, photoToken)).statusCode, 401); } finally {
    await prisma.user.update({ where: { id: A.ids.supUser }, data: { tokenInvalidBefore: null } });
  }
  await prisma.user.update({ where: { id: A.ids.supUser }, data: { isActive: false } });
  try { assert.equal((await open(photoA, photoToken)).statusCode, 401); } finally {
    await prisma.user.update({ where: { id: A.ids.supUser }, data: { isActive: true } });
  }
  await prisma.organization.update({ where: { id: A.orgId }, data: { status: 'SUSPENDED' } });
  try { assert.equal((await open(photoA, photoToken)).statusCode, 403); } finally {
    await prisma.organization.update({ where: { id: A.orgId }, data: { status: 'ACTIVE' } });
  }
  assert.equal((await open(photoA, photoToken)).statusCode, 200, 'back to normal');
});

test('an expired photo token is refused', { skip }, async () => {
  const old = jwt.sign({ sub: A.ids.supUser, orgId: A.orgId, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET, { audience: 'images' });
  assert.equal((await open(photoA, old)).statusCode, 401);
});

test('a photo token for one hospital does not open another\'s photos even if its user moved there', { skip }, async () => {
  const forOther = jwt.sign({ sub: A.ids.supUser, orgId: B.orgId }, process.env.JWT_SECRET, { audience: 'images', expiresIn: 600 });
  assert.equal((await open(photoB, forOther)).statusCode, 403, 'the user still belongs to A');
  assert.equal((await open(photoA, forOther)).statusCode, 403, 'the token names B');
});

test('the full sign-in still opens photos, for pages cached on phones', { skip }, async () => {
  assert.equal((await open(photoA, A.tokens.SUPERVISOR)).statusCode, 200);
  assert.equal((await open(photoA, A.tokens.ADMIN)).statusCode, 200);
  assert.equal((await open(photoB, A.tokens.ADMIN)).statusCode, 403);
});

// Review 28 Dec 2026 (shared-photo-token-frozen-url): the photo token lived 6 hours, so a photo
// address built when a page opened (the Locations QR card's logo) stopped working while the
// 24-hour sign-in, which production put there, still held. It now ends with its sign-in.
test('the photo token from /auth/me ends exactly when the sign-in ends (never later, never sooner)', { skip }, async () => {
  for (const hoursLeft of [23, 2]) {
    const exp = Math.floor(Date.now() / 1000) + hoursLeft * 3600;
    const login = jwt.sign({ userId: A.ids.supUser, orgId: A.orgId, role: 'SUPERVISOR', exp }, process.env.JWT_SECRET);
    const body = (await me(login)).json();
    assert.equal(jwt.decode(body.photoToken).exp, exp, `${hoursLeft} h left`);
    assert.ok(Math.abs(body.photoTokenExpiresIn - hoursLeft * 3600) <= 5, `${hoursLeft} h left: ${body.photoTokenExpiresIn}`);
    assert.equal(jwt.decode(body.photoToken).aud, 'images', 'still opens photos only');
  }
});

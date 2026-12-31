'use strict';

// Bug C4: the QR print page now asks POST /api/locations/qr-svgs for 100 rooms per call.
// This pins what the page relies on: a call of 100 rooms answers all 100 QRs, the route still
// refuses more than 500, and it never answers another hospital's rooms.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, roomIds, adminToken, supToken, otherAdminToken;
const post = (token, payload) => app.inject({ method: 'POST', url: '/api/locations/qr-svgs', payload, headers: { authorization: `Bearer ${token}` } });
const sign = (user) => require('jsonwebtoken').sign({ userId: user.id, orgId: user.orgId, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Big Hospital', slug: `qrchunk-${tag}` } });
  const user = (name, role, o = org.id) => prisma.user.create({ data: { orgId: o, name, role, email: `${name.replace(/ /g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
  roomIds = Array.from({ length: 100 }, () => crypto.randomUUID());
  await prisma.location.createMany({
    data: roomIds.map((id, i) => ({ id, orgId: org.id, name: `Room ${i}`, type: 'ROOM', qrCode: `QRC${tag.toUpperCase()}${i}` }))
  });
  adminToken = sign(await user('Admin', 'ADMIN'));
  supToken = sign(await user('Sup', 'SUPERVISOR'));
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `qrchunk-other-${tag}` } });
  otherAdminToken = sign(await user('Other Admin', 'ADMIN', other.id));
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

test('a call of 100 rooms answers a QR for each of them', { skip }, async () => {
  const res = await post(adminToken, { ids: roomIds, type: 'scan' });
  assert.equal(res.statusCode, 200, res.body);
  const { svgs } = res.json();
  assert.deepEqual(Object.keys(svgs).sort(), [...roomIds].sort());
  assert.ok(Object.values(svgs).every((s) => s.startsWith('<svg')));
});

// Bug C5: printed cards showed https://<slug>.kodspot.com/<code>, an address that goes nowhere.
// The answer now also says the address each QR encodes, so the card can print that.
test('the answer also gives the address each QR encodes (room /s/, attendance /a/)', { skip }, async () => {
  const { APP_URL } = require('../../src/config/env');
  const rooms = await prisma.location.findMany({ where: { id: { in: roomIds } }, select: { id: true, qrCode: true } });
  for (const type of ['scan', 'attendance']) {
    const res = await post(adminToken, { ids: roomIds, type });
    const { svgs, urls } = res.json();
    assert.equal(Object.keys(svgs).length, 100, 'svgs still there');
    for (const r of rooms) assert.equal(urls[r.id], `${APP_URL}${type === 'scan' ? '/s/' : '/a/'}${r.qrCode}`);
  }
  const other = await post(otherAdminToken, { ids: roomIds, type: 'scan' });
  assert.deepEqual(other.json().urls, {}, 'no address for another hospital\'s rooms');
});

// Bug C5, Locations page: the single QR image also reports its address, in a header.
test('GET /locations/:id/qr-image reports the address its QR encodes; not for another hospital', { skip }, async () => {
  const { APP_URL } = require('../../src/config/env');
  const room = await prisma.location.findUnique({ where: { id: roomIds[0] }, select: { qrCode: true } });
  const get = (token) => app.inject({ method: 'GET', url: `/api/locations/${roomIds[0]}/qr-image`, headers: { authorization: `Bearer ${token}` } });
  const res = await get(adminToken);
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.startsWith('<svg'), 'body is still the SVG');
  assert.equal(res.headers['x-qr-url'], `${APP_URL}/s/${room.qrCode}`);
  const other = await get(otherAdminToken);
  assert.equal(other.statusCode, 404);
  assert.equal(other.headers['x-qr-url'], undefined);
});

test('more than 500 rooms in one call is still refused', { skip }, async () => {
  const ids = Array.from({ length: 501 }, () => crypto.randomUUID());
  const res = await post(adminToken, { ids, type: 'scan' });
  assert.equal(res.statusCode, 400);
});

test('another hospital\'s admin gets no QR for these rooms', { skip }, async () => {
  const res = await post(otherAdminToken, { ids: roomIds, type: 'attendance' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().svgs, {});
});

test('a supervisor cannot use it', { skip }, async () => {
  const res = await post(supToken, { ids: roomIds.slice(0, 1), type: 'scan' });
  assert.equal(res.statusCode, 403);
});

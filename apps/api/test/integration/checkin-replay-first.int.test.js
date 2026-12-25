'use strict';

// Bug O3: a floor check-in sent again from the phone's outbox (same clientRef, its answer
// was lost) was looked up only after the "check-in is off" and scan-time checks, so a
// check-in that was saved could be refused, for example when an admin switched check-in
// off meanwhile, and the phone showed it as "not saved". A replay is answered first, as
// cleaning records and vacant-room marks are.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, A, B;

const checkIn = (h, payload) => app.inject({ method: 'POST', url: '/api/floor-check-ins', payload, headers: { authorization: `Bearer ${h.token}` } });
const setCheckIn = (h, value) => prisma.orgSetting.upsert({
  where: { orgId_key: { orgId: h.orgId, key: 'supervisor.floorCheckInRequired' } },
  create: { orgId: h.orgId, key: 'supervisor.floorCheckInRequired', value }, update: { value }
});

async function hospital(label) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: `Replay Check-in ${label}`, slug: `o3-${label}-${tag}`, attendanceMode: 'semi' } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: `Sup ${label}`, role: 'SUPERVISOR', email: `o3-${label}-${tag}@example.invalid`, passwordHash: 'x' } });
  const floor = await prisma.location.create({ data: { orgId: org.id, name: 'Floor 1', type: 'FLOOR', qrCode: `O3${tag.toUpperCase()}` } });
  return {
    orgId: org.id, floor,
    token: require('jsonwebtoken').sign({ userId: sup.id, orgId: org.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' })
  };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  A = await hospital('a');
  B = await hospital('b');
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

test('a saved check-in sent again after an admin switched check-in off: answered with the saved row', { skip }, async () => {
  await setCheckIn(A, true);
  const clientRef = 'ci-' + crypto.randomUUID();
  const first = await checkIn(A, { locationId: A.floor.id, scannedAgoMs: 60000, clientRef });
  assert.equal(first.statusCode, 201, first.body);
  await setCheckIn(A, false);
  const again = await checkIn(A, { locationId: A.floor.id, scannedAgoMs: 90000, clientRef });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().duplicate, true);
  assert.equal(again.json().checkIn.id, first.json().checkIn.id);
  assert.equal(again.json().checkIn.scannedAt, first.json().checkIn.scannedAt);
  assert.equal(await prisma.floorCheckIn.count({ where: { orgId: A.orgId, clientRef } }), 1);
  // A new check-in while it is off is still refused.
  const fresh = await checkIn(A, { locationId: A.floor.id, clientRef: 'ci-' + crypto.randomUUID() });
  assert.equal(fresh.statusCode, 409, fresh.body);
  assert.equal(fresh.json().code, 'CHECK_IN_OFF');
});

test('hospital wall: another hospital sending the same clientRef is not answered with this hospital\'s check-in', { skip }, async () => {
  await setCheckIn(A, true);
  const clientRef = 'ci-' + crypto.randomUUID();
  const mine = await checkIn(A, { locationId: A.floor.id, clientRef });
  assert.equal(mine.statusCode, 201, mine.body);
  await setCheckIn(B, false);
  const theirs = await checkIn(B, { locationId: B.floor.id, clientRef });
  assert.equal(theirs.statusCode, 409, theirs.body);
  assert.equal(theirs.json().code, 'CHECK_IN_OFF');
  assert.ok(!theirs.body.includes(mine.json().checkIn.id), 'nothing of hospital A in the answer');
  assert.equal(await prisma.floorCheckIn.count({ where: { orgId: B.orgId } }), 0);
});

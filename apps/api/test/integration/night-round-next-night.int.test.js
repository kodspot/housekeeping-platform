'use strict';

// Bug N3: a room cleaned after midnight was blocked from the next night's round.
// Scenario: the hospital's Night round runs 8 PM to 6 AM. Last night's round reached Ward 2
// at 1:00 AM. This evening at 9:00 PM the supervisor cleans Ward 2 for tonight's Night round:
// the server refused, "already cleaned for NIGHT shift today at 01:00 am".
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FIXED_NOW = Date.parse('2026-09-17T21:00:00+05:30'); // 9 PM in India
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}

let prisma, app, fakeS3, photo, room, worker, supToken;

const submitNight = (more = {}) => {
  const boundary = `----n3${crypto.randomUUID()}`;
  const fields = { locationId: room.id, workerIds: JSON.stringify([worker.id]), shift: 'NIGHT', ...more };
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return app.inject({
    method: 'POST', url: '/api/cleaning-records', payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${supToken}` }
  });
};

before(async () => {
  if (skip) return;
  global.Date = FixedDate;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Night Hospital', slug: `night-${tag}`, enabledModules: ['hk'] } });
  const orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Night Sup', email: `night-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  room = await prisma.location.create({ data: { orgId, name: 'Ward 2', type: 'ROOM', qrCode: `NIGHT${tag.toUpperCase()}` } });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'NIGHT', startHour: 20, endHour: 6 } });
  // Last night's round reached the room at 1:00 AM today.
  await prisma.cleaningRecord.create({ data: { orgId, locationId: room.id, supervisorId: sup.id, shift: 'NIGHT', cleanedAt: new RealDate('2026-09-17T01:00:00+05:30') } });
  supToken = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
  fakeS3.close();
});

test('a room cleaned at 1 AM in last night\'s round can be cleaned in tonight\'s round', { skip }, async () => {
  const res = await submitNight();
  assert.equal(res.statusCode, 200, res.body);
});

test('a first pass of 11 PM that waited on another phone is still saved after the second pass of 1 AM (review, 31 Dec)', { skip }, async () => {
  const res = await submitNight({ clientRef: crypto.randomUUID(), sentAt: String(FIXED_NOW), submittedAt: String(Date.parse('2026-09-16T23:00:00+05:30')) });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(new RealDate(res.json().cleanedAt).toISOString(), '2026-09-16T17:30:00.000Z');
});

test('a second cleaning in the same night is still refused', { skip }, async () => {
  const res = await submitNight();
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().code, 'DUPLICATE_CLEANING');
});

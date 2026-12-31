'use strict';

// Bug N4: a night round could not be submitted after 06:00, even late with a reason, and the
// error said "it has not started yet". Since N3, a moment after the night ended belongs to the
// night that began the evening before (roundOccurrence), which has started: after 06:00 a Night
// record is a late one for last night (a reason is asked, as for a day round after it ended).
// Scenario: Night 8 PM-6 AM, Morning from 8 AM; it is 7:00 AM.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FIXED_NOW = Date.parse('2026-09-17T07:00:00+05:30'); // 7 AM in India
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}

let prisma, app, fakeS3, photo, room, cleanedRoom, worker, supToken;

const submit = (shift, roomId, lateReason) => {
  const boundary = `----n4${crypto.randomUUID()}`;
  const fields = { locationId: roomId, workerIds: JSON.stringify([worker.id]), shift, ...(lateReason ? { lateReason } : {}) };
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
  room = await prisma.location.create({ data: { orgId, name: 'Ward 2', type: 'ROOM', qrCode: `NIGHTA${tag.toUpperCase()}` } });
  cleanedRoom = await prisma.location.create({ data: { orgId, name: 'Ward 5', type: 'ROOM', qrCode: `NIGHTB${tag.toUpperCase()}` } });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'NIGHT', startHour: 20, endHour: 6 } });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'MORNING', startHour: 8, endHour: 14 } });
  // Last night's round reached Ward 5 at 1:00 AM today.
  await prisma.cleaningRecord.create({ data: { orgId, locationId: cleanedRoom.id, supervisorId: sup.id, shift: 'NIGHT', cleanedAt: new RealDate('2026-09-17T01:00:00+05:30') } });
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

test('at 7 AM, last night\'s round is saved as late with a reason', { skip }, async () => {
  const res = await submit('NIGHT', room.id, 'Ward was locked until morning');
  assert.equal(res.statusCode, 200, res.body);
  const saved = await prisma.cleaningRecord.findFirst({ where: { locationId: room.id }, select: { isLate: true, lateReason: true, shift: true } });
  assert.deepEqual(saved, { isLate: true, lateReason: 'Ward was locked until morning', shift: 'NIGHT' });
});

test('without a reason it asks for one (not "not started yet")', { skip }, async () => {
  const other = await prisma.location.create({ data: { orgId: room.orgId, name: 'Ward 7', type: 'ROOM', qrCode: `NIGHTC${crypto.randomUUID().slice(0, 8).toUpperCase()}` } });
  const res = await submit('NIGHT', other.id);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'SHIFT_MISMATCH');
});

test('it counts against last night: a room cleaned at 1 AM is already done', { skip }, async () => {
  const res = await submit('NIGHT', cleanedRoom.id, 'late');
  assert.equal(res.statusCode, 409, res.body);
});

test('a day round that has not started yet is still refused (unchanged)', { skip }, async () => {
  const res = await submit('MORNING', room.id);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'FUTURE_SHIFT');
});

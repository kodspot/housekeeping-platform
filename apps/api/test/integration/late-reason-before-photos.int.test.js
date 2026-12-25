'use strict';

// C1 (server part): a cleaning sent outside its round without a reason was refused only after
// its photos were stored in the bucket. The refusal (SHIFT_MISMATCH, "Please provide a reason")
// is right, but the photos were kept with no record pointing at them, and the clean-up job never
// deletes them. Now the reason is checked before any photo is stored.
// Scenario: Morning 8 AM-2 PM, Afternoon 2-8 PM; at 2:05 PM a Morning record is sent.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FIXED_NOW = Date.parse('2026-09-17T14:05:00+05:30'); // 2:05 PM in India
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}

let prisma, app, fakeS3, photo, room, worker, supToken;
let stored = 0; // photos written to the bucket

const submit = (shift, lateReason) => {
  const boundary = `----c1${crypto.randomUUID()}`;
  const fields = { locationId: room.id, workerIds: JSON.stringify([worker.id]), shift, ...(lateReason ? { lateReason } : {}) };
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
  fakeS3.on('request', (req) => { if (req.method === 'PUT') stored++; });
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Late Reason Hospital', slug: `latereason-${tag}`, enabledModules: ['hk'] } });
  const orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `late-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  room = await prisma.location.create({ data: { orgId, name: 'Ward 3', type: 'ROOM', qrCode: `LATEC1${tag.toUpperCase()}` } });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'MORNING', startHour: 8, endHour: 14 } });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'AFTERNOON', startHour: 14, endHour: 20 } });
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

test('a late record without a reason is refused before its photos are stored', { skip }, async () => {
  const res = await submit('MORNING');
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().code, 'SHIFT_MISMATCH');
  assert.equal(res.json().expectedShift, 'AFTERNOON');
  assert.equal(stored, 0, 'no photo left in the bucket for a refused record');
});

test('with the reason it is saved as late, with its photo (unchanged)', { skip }, async () => {
  const res = await submit('MORNING', 'Ward was busy with a patient');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(stored, 1);
  const saved = await prisma.cleaningRecord.findFirst({ where: { locationId: room.id }, select: { isLate: true, lateReason: true, expectedShift: true } });
  assert.deepEqual(saved, { isLate: true, lateReason: 'Ward was busy with a patient', expectedShift: 'AFTERNOON' });
});

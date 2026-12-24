'use strict';

// Bug C2: the cleaning screen keeps each hospital's round times for 5 minutes. Saving new
// round times was meant to clear that copy (attendance.js PUT /shift-config), but the clear
// never ran, so for up to 5 minutes submissions were checked against the old times. Real
// case: the admin moves the Afternoon round earlier; a supervisor who submits an Afternoon
// cleaning right after is refused with "it has not started yet".
//
// The clock stands still during the test, so the 5 minutes can never run out by themselves.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FIXED_NOW = Date.parse('2026-09-17T06:30:00.000Z');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}

let prisma, app, fakeS3, photo, room, worker, adminToken, supToken;

function cleaningForm(fields) {
  const boundary = `----c2${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submitAfternoon = () => {
  const form = cleaningForm({ locationId: room.id, shift: 'AFTERNOON', workerIds: JSON.stringify([worker.id]), lateReason: 'round times test' });
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: form.payload, headers: { ...form.headers, authorization: `Bearer ${supToken}` } });
};
const setAfternoon = (startHour, endHour) => app.inject({
  method: 'PUT', url: '/api/shift-config', headers: { authorization: `Bearer ${adminToken}` },
  payload: { shifts: [{ shift: 'AFTERNOON', startHour, startMin: 0, endHour, endMin: 0 }] }
});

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
  const org = await prisma.organization.create({ data: { name: 'Round Times Hospital', slug: `rounds-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `rounds-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: 'Sup', email: `rounds-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  worker = await prisma.worker.create({ data: { orgId: org.id, name: 'Asha' } });
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 2', type: 'ROOM', qrCode: `ROUNDS${tag.toUpperCase()}` } });
  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  supToken = jwt.sign({ userId: sup.id, orgId: org.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('new round times apply to the very next cleaning submission', { skip }, async () => {
  const hour = Math.floor(((Date.now() + 5.5 * 3600 * 1000) % 86400000) / 3600000); // the hour in India, as the server reads it (cleaning.js, bug C11)
  // The Afternoon round starts 2 hours from now: a submission is refused...
  assert.equal((await setAfternoon(hour + 2, hour + 3)).statusCode, 200);
  const early = await submitAfternoon();
  assert.equal(early.statusCode, 400, early.body);
  assert.equal(early.json().code, 'FUTURE_SHIFT');

  // ...the admin moves it to have started 2 hours ago: the next submission is accepted.
  assert.equal((await setAfternoon(hour - 2, hour + 3)).statusCode, 200);
  const after = await submitAfternoon();
  assert.ok(after.statusCode < 300, `${after.statusCode} ${after.body}`);
});

'use strict';

// Bug S12: the length and type checks of the complaint, nursing-report and staff-ticket
// forms ran only when no photo was attached. With a photo (multipart) nothing was checked,
// so an anonymous visitor could store about 1 MB of text per complaint. Each form must
// apply the same rules either way; a normal submission with a photo must still work.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma;
let app;
let fakeS3;
let photo;
let room;
let adminToken;

function multipart(fields) {
  const boundary = `----limits${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const send = (url, fields, headers = {}) => {
  const mp = multipart(fields);
  return app.inject({ method: 'POST', url, payload: mp.payload, headers: { ...mp.headers, ...headers }, remoteAddress: `198.51.100.${Math.floor(Math.random() * 250)}` });
};

before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toUpperCase();
  const org = await prisma.organization.create({ data: { name: 'Limits Hospital', slug: `limits-${tag.toLowerCase()}`, enabledModules: ['hk', 'complaints', 'nursing'] } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `limits-${tag.toLowerCase()}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 1', type: 'ROOM', qrCode: `LIMITS${tag}` } });
  adminToken = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
  if (fakeS3) fakeS3.close();
});

const LONG = 'x'.repeat(2000);

test('QR complaint with a photo: same limits as without one', { skip }, async () => {
  const ok = await send('/api/public/complaint', { locationId: room.id, issueType: 'OTHER', description: 'Tap leaking' });
  assert.ok(ok.statusCode < 300, `a normal complaint with a photo still works: ${ok.statusCode} ${ok.body.slice(0, 120)}`);
  const long = await send('/api/public/complaint', { locationId: room.id, issueType: 'OTHER', description: LONG });
  assert.equal(long.statusCode, 400, 'a 2,000-character description is refused, as without a photo');
  const name = await send('/api/public/complaint', { locationId: room.id, issueType: 'OTHER', guestName: LONG });
  assert.equal(name.statusCode, 400, 'an over-long name is refused');
});

test('nursing report with a photo: same limits as without one', { skip }, async () => {
  const ok = await send('/api/public/nursing-complaint', { locationId: room.id, issueType: 'SPILL', nurseName: 'Nurse Asha', description: 'Spill near bed 2' });
  assert.ok(ok.statusCode < 300, `a normal nursing report with a photo still works: ${ok.statusCode} ${ok.body.slice(0, 120)}`);
  const long = await send('/api/public/nursing-complaint', { locationId: room.id, issueType: 'SPILL', nurseName: 'Nurse Asha', description: LONG });
  assert.equal(long.statusCode, 400, 'a 2,000-character description is refused');
});

test('staff ticket with a photo: same limits as without one', { skip }, async () => {
  const auth = { authorization: `Bearer ${adminToken}` };
  const ok = await send('/api/tickets', { locationId: room.id, title: 'Broken light', description: 'Bulb out' }, auth);
  assert.ok(ok.statusCode < 300, `a normal ticket with a photo still works: ${ok.statusCode} ${ok.body.slice(0, 120)}`);
  const long = await send('/api/tickets', { locationId: room.id, title: LONG }, auth);
  assert.equal(long.statusCode, 400, 'a 2,000-character title is refused (limit 200)');
});

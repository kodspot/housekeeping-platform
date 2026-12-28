'use strict';

// Review visitor-tickets-crlf-limit: browsers send each line break of a multipart form field as
// CRLF (two characters), but a textarea's maxlength counts it once. A 490-character complaint,
// nursing or review note with line breaks that the 500-character box allowed was refused
// ("Validation failed" / "Note must be 500 characters or fewer."). The staff ticket form (1,000
// characters) had the same gap. A line break counts once, as for cleaning notes (cleaning.js).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, photo, org, room, adminToken;

// Typed in the box: `lines` lines of 9 letters, each ending in a line break (10 characters per line).
const typed = (lines) => Array.from({ length: lines }, (_, i) => String.fromCharCode(97 + (i % 26)).repeat(9) + '\n').join('');
const sentByBrowser = (text) => text.replace(/\n/g, '\r\n');

function multipart(fields, fileField) {
  const boundary = `----crlf${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const send = (url, fields, fileField = 'images', headers = {}) => {
  const mp = multipart(fields, fileField);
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
  org = await prisma.organization.create({ data: { name: 'Line Breaks Hospital', slug: `line-breaks-${tag.toLowerCase()}`, enabledModules: ['hk', 'complaints', 'nursing'] } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `crlf-${tag.toLowerCase()}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 1', type: 'ROOM', qrCode: `CRLF${tag}` } });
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

const NOTE = typed(49); // 490 characters in the box, 539 as the browser sends it

test('QR complaint with a photo: a 490-character description with line breaks is accepted', { skip }, async () => {
  assert.equal(NOTE.length, 490);
  const res = await send('/api/public/complaint', { locationId: room.id, issueType: 'OTHER', description: sentByBrowser(NOTE) });
  assert.ok(res.statusCode < 300, `${res.statusCode} ${res.body.slice(0, 200)}`);
  const t = await prisma.ticket.findFirst({ where: { orgId: org.id, source: 'PUBLIC' }, orderBy: { createdAt: 'desc' }, select: { description: true } });
  assert.equal(t.description, NOTE.trim());
  const long = await send('/api/public/complaint', { locationId: room.id, issueType: 'OTHER', description: sentByBrowser(typed(51)) });
  assert.equal(long.statusCode, 400, 'over 500 characters is still refused');
});

test('nursing report with a photo: a 490-character description with line breaks is accepted', { skip }, async () => {
  const res = await send('/api/public/nursing-complaint', { locationId: room.id, issueType: 'SPILL', nurseName: 'Nurse Asha', description: sentByBrowser(NOTE) });
  assert.ok(res.statusCode < 300, `${res.statusCode} ${res.body.slice(0, 200)}`);
  const long = await send('/api/public/nursing-complaint', { locationId: room.id, issueType: 'SPILL', nurseName: 'Nurse Asha', description: sentByBrowser(typed(51)) });
  assert.equal(long.statusCode, 400, 'over 500 characters is still refused');
});

test('review link, "Not resolved" with a photo: a 490-character note with line breaks is recorded', { skip }, async () => {
  const reviewToken = crypto.randomBytes(32).toString('hex');
  const ticket = await prisma.ticket.create({ data: { orgId: org.id, locationId: room.id, title: 'Room Not Clean — Ward 1', source: 'PUBLIC',
    status: 'RESOLVED', reviewToken, reviewStatus: 'PENDING', reviewExpiresAt: new Date(Date.now() + 86400000) } });
  const res = await send(`/api/public/review/${reviewToken}`, { action: 'REJECT', note: sentByBrowser(NOTE) }, 'reviewImage');
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const after = await prisma.ticket.findUnique({ where: { id: ticket.id }, select: { reviewStatus: true, reviewNote: true, status: true } });
  assert.deepEqual(after, { reviewStatus: 'REJECTED', reviewNote: NOTE.trim(), status: 'OPEN' });
});

test('staff ticket with a photo: a 990-character description with line breaks is accepted', { skip }, async () => {
  const auth = { authorization: `Bearer ${adminToken}` };
  const res = await send('/api/tickets', { locationId: room.id, title: 'Broken light', description: sentByBrowser(typed(99)) }, 'image', auth);
  assert.ok(res.statusCode < 300, `${res.statusCode} ${res.body.slice(0, 200)}`);
  const long = await send('/api/tickets', { locationId: room.id, title: 'Broken light', description: sentByBrowser(typed(101)) }, 'image', auth);
  assert.equal(long.statusCode, 400, 'over 1,000 characters is still refused');
});

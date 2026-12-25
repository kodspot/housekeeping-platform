'use strict';

// Master audit M53 (public part, S12 family). A guest's "Not resolved" note on the review link
// (public/review.html, maxlength 500) was checked for length only when no photo was attached.
// Sent with a photo (multipart), any length was stored. Same 500 limit either way now; a normal
// rejection with a photo still works. The complaint and nursing forms were already fixed (S12).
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
let org;
let room;

function multipart(fields) {
  const boundary = `----review${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="reviewImage"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const sendWithPhoto = (token, fields) => {
  const mp = multipart(fields);
  return app.inject({ method: 'POST', url: `/api/public/review/${token}`, payload: mp.payload, headers: mp.headers, remoteAddress: `198.51.100.${Math.floor(Math.random() * 250)}` });
};

// A resolved ticket waiting for the guest's answer on its review link.
async function waitingForReview() {
  const reviewToken = crypto.randomBytes(32).toString('hex');
  const ticket = await prisma.ticket.create({ data: { orgId: org.id, locationId: room.id, title: 'Room Not Clean — Ward 1', source: 'PUBLIC',
    status: 'RESOLVED', reviewToken, reviewStatus: 'PENDING', reviewExpiresAt: new Date(Date.now() + 86400000) } });
  return { ticket, reviewToken };
}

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
  org = await prisma.organization.create({ data: { name: 'Review Limits Hospital', slug: `review-limits-${tag.toLowerCase()}`, enabledModules: ['hk', 'complaints'] } });
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 1', type: 'ROOM', qrCode: `RVLIM${tag}` } });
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

test('review link, "Not resolved" with a photo: a note over 500 characters is refused, as without a photo', { skip }, async () => {
  const { ticket, reviewToken } = await waitingForReview();
  const long = await sendWithPhoto(reviewToken, { action: 'REJECT', note: 'x'.repeat(2000) });
  assert.equal(long.statusCode, 400, long.body.slice(0, 200));
  const after = await prisma.ticket.findUnique({ where: { id: ticket.id }, select: { reviewStatus: true, reviewNote: true, status: true } });
  assert.deepEqual(after, { reviewStatus: 'PENDING', reviewNote: null, status: 'RESOLVED' }, 'nothing stored; the guest can answer again');
});

test('review link, "Not resolved" with a photo: a normal note still works (unchanged)', { skip }, async () => {
  const { ticket, reviewToken } = await waitingForReview();
  const note = 'Floor still wet near bed 2. ' + 'y'.repeat(472); // exactly 500 characters
  const ok = await sendWithPhoto(reviewToken, { action: 'REJECT', note });
  assert.equal(ok.statusCode, 200, ok.body.slice(0, 200));
  const after = await prisma.ticket.findUnique({ where: { id: ticket.id }, select: { reviewStatus: true, reviewNote: true, status: true, reviewImageUrl: true } });
  assert.equal(after.reviewStatus, 'REJECTED');
  assert.equal(after.reviewNote, note);
  assert.equal(after.status, 'OPEN');
  assert.match(after.reviewImageUrl, new RegExp(`^/images/uploads/${org.id}/`), 'the photo is kept');
});

'use strict';

// Bug C8: the cleaning page takes any image (accept="image/*") and passes a HEIC photo through
// unchanged (public/js/photo-shrink.js shrinks only JPEG). The server accepts HEIC and tries to
// turn it into JPEG, but the sharp build in use has no HEVC decoder ("Support for this
// compression format has not been built in: HEVC"), so every HEIC photo was refused with
// "Invalid image file. Please upload a valid JPG, PNG, WebP, or HEIC image.": the phone showed
// "Not saved" with a message saying HEIC is fine. It now says HEIC photos cannot be read.
//
// HEIC below: a real 64 x 64 HEVC still (made with ffmpeg's libx265, wrapped as HEIF item hvc1).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const HEIC = Buffer.from('AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAABKm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAFKAAAAFwAAAK5pcHJwAAAAkWlwY28AAAB1aHZjQwEBYAAAAAAAAAAAAFrwAPz9+PgAAA8DoAABABhAAQwB//8BYAAAAwCQAAADAAADAB6VmAmhAAEAKEIBAQFgAAADAJAAAAMAAAMAHqAggQWWVmkkyvAWgIAAAAMAgAAADISiAAEAB0QBwXK0IkAAAAAUaXNwZQAAAAAAAABAAAAAQAAAABVpcG1hAAAAAAAAAAEAAQKBAgAAAB9tZGF0AAAAEygBrx2A98+A//HMH8peFzOVrx8=', 'base64');

let prisma, app, fakeS3, jpeg, orgId, room, worker, supToken, other;

function form(fields, file) {
  const boundary = `----c8${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submit = (file, token = supToken, w = worker) => {
  const f = form({ locationId: room.id, workerIds: JSON.stringify([w.id]), clientRef: `c8-${crypto.randomUUID()}` }, file);
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${token}` } });
};

before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  jpeg = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'HEIC Hospital', slug: `c8-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true } });
  orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `c8-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  room = await prisma.location.create({ data: { orgId, name: 'Ward 8', type: 'ROOM', qrCode: `CHEIC${tag.toUpperCase()}` } });
  supToken = jwt.sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const org2 = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `c8-other-${tag}`, enabledModules: ['hk'] } });
  const sup2 = await prisma.user.create({ data: { orgId: org2.id, name: 'Sup B', email: `c8-other-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  other = {
    token: jwt.sign({ userId: sup2.id, orgId: org2.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
    worker: await prisma.worker.create({ data: { orgId: org2.id, name: 'Ravi' } })
  };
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
  fakeS3.close();
});

const saved = () => prisma.cleaningRecord.count({ where: { orgId } });

test('the fixture is a real HEIC (HEVC) that this server\'s sharp cannot decode', { skip }, async () => {
  const sharp = require('sharp');
  const meta = await sharp(HEIC).metadata();
  assert.deepEqual([meta.format, meta.compression, meta.width], ['heif', 'hevc', 64]);
  await assert.rejects(sharp(HEIC).jpeg().toBuffer(), /HEVC/);
});

test('C8: a HEIC photo is refused with a message that says HEIC cannot be read; nothing saved', { skip }, async () => {
  const before = await saved();
  const res = await submit({ name: 'IMG_0001.HEIC', type: 'image/heic', data: HEIC });
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /HEIC photos cannot be read/);
  assert.doesNotMatch(res.json().error, /valid JPG, PNG, WebP, or HEIC/);
  assert.equal(await saved(), before);
});

test('a JPEG and a broken JPEG answer as before', { skip }, async () => {
  const ok = await submit({ name: 'p.jpg', type: 'image/jpeg', data: jpeg });
  assert.ok(ok.statusCode < 300, ok.body);
  const broken = await submit({ name: 'p.jpg', type: 'image/jpeg', data: Buffer.from('not a picture') });
  assert.equal(broken.statusCode, 400);
  assert.equal(broken.json().error, 'Invalid image file. Please upload a valid JPG, PNG, WebP, or HEIC image.');
});

test('another hospital\'s supervisor cannot submit for this room (hospital wall)', { skip }, async () => {
  const res = await submit({ name: 'p.jpg', type: 'image/jpeg', data: jpeg }, other.token, other.worker);
  assert.equal(res.statusCode, 404, res.body);
});

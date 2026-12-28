'use strict';

// Stored pictures are only ever shown as pictures: every answer of /api/images carries a policy
// that stops any script in the file from running if the address is opened directly, and an SVG
// logo the server cannot turn into a plain picture is refused instead of being stored as it is.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, org, saTok, adTok;

function multipart(name, type, data) {
  const b = '----t' + crypto.randomUUID();
  return { payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}

before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
  const jwt = require('jsonwebtoken');
  const tag = crypto.randomUUID().slice(0, 8);
  org = await prisma.organization.create({ data: { name: 'Picture Hospital', slug: `pic-${tag}`, enabledModules: ['hk'] } });
  const sa = await prisma.user.create({ data: { name: 'Owner', email: `sa-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  saTok = jwt.sign({ userId: sa.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  adTok = jwt.sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(async () => { if (app) await app.close(); if (prisma) await prisma.$disconnect(); if (fakeS3) fakeS3.close(); });

test('every stored picture is answered with a policy that runs no script', { skip }, async () => {
  const png = await require('sharp')({ create: { width: 16, height: 16, channels: 3, background: '#123456' } }).png().toBuffer();
  const f = multipart('logo.png', 'image/png', png);
  const up = await app.inject({ method: 'POST', url: `/api/superadmin/organizations/${org.id}/logo`, payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${saTok}` } });
  assert.equal(up.statusCode, 200, up.body);
  const img = await app.inject({ method: 'GET', url: `/api${up.json().logoUrl}?token=${adTok}` });
  assert.equal(img.statusCode, 200);
  const csp = img.headers['content-security-policy'] || '';
  assert.match(csp, /sandbox/, 'sandboxed');
  assert.match(csp, /default-src 'none'/, 'nothing loads or runs');
});

test('an SVG logo the server cannot turn into a plain picture is refused, not stored as it is', { skip }, async () => {
  // Far too large for the picture converter, so it cannot be turned into a plain picture.
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900000" height="900000"><rect width="10" height="10"/></svg>');
  const f = multipart('logo.svg', 'image/svg+xml', svg);
  const before = (await prisma.organization.findUnique({ where: { id: org.id } })).logoUrl;
  const up = await app.inject({ method: 'POST', url: `/api/superadmin/organizations/${org.id}/logo`, payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${saTok}` } });
  assert.equal(up.statusCode, 400, up.body);
  assert.equal((await prisma.organization.findUnique({ where: { id: org.id } })).logoUrl, before, 'the logo is unchanged');
  assert.ok(before, 'the first test stored a logo');
  const old = await app.inject({ method: 'GET', url: `/api${before}?token=${adTok}` });
  assert.equal(old.statusCode, 200, 'the old logo still opens (its file was not deleted)');
});

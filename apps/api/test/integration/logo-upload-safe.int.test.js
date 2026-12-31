'use strict';

// Hospital logo uploads (super admin and hospital admin routes).
// - The old logo was deleted from the bucket before the new one was stored: when storing the new
//   one failed, the hospital was left pointing at a deleted picture (broken logo on QR cards).
// - The super admin route took an SVG with a script in it; the admin route already refused it.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('node:http');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, bucket, png, A, B, ownerToken;
// The fake bucket, plus a switch that makes every store fail and a list of deleted keys.
let failPuts = false;
const deleted = [];

function form(file) {
  const boundary = `----logo${crypto.randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`),
    file.data, Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const PNG = () => ({ name: 'logo.png', type: 'image/png', data: png });
// The hospital admin's logo upload asks for the password again (Settings page): every upload
// here carries that user's password pass.
const passFor = (token) => {
  const jwt = require('jsonwebtoken');
  return jwt.sign({ userId: jwt.decode(token).userId, purpose: 'settings' }, require('../../src/lib/settings-confirm').confirmSecret());
};
const upload = (url, token, file, extra = {}) => {
  const f = form(file);
  return app.inject({ method: 'POST', url, payload: f.payload, headers: { ...f.headers, ...extra, authorization: `Bearer ${token}`, 'x-confirm-token': passFor(token) } });
};
const logoOf = async (orgId) => (await prisma.organization.findUnique({ where: { id: orgId }, select: { logoUrl: true } })).logoUrl;
const keyOf = (logoUrl) => logoUrl.replace('/images/', '');
const wasDeleted = (logoUrl) => deleted.some((u) => u.endsWith(keyOf(logoUrl)));

before(async () => {
  if (skip) return;
  const inner = require('../../../../e2e/fake-s3').createFakeS3().listeners('request')[0];
  bucket = http.createServer((req, res) => {
    if (req.method === 'PUT' && failPuts) { req.resume(); return res.writeHead(500).end('<Error><Code>InternalError</Code></Error>'); }
    if (req.method === 'DELETE') deleted.push(req.url.split('?')[0]);
    return inner(req, res);
  }).listen(0, '127.0.0.1');
  await require('node:events').once(bucket, 'listening');
  png = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#2255aa' } }).png().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${bucket.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const sign = (u) => jwt.sign({ userId: u.id, orgId: u.orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const hospital = async (label) => {
    const org = await prisma.organization.create({ data: { name: `Logo ${label}`, slug: `logo-${label}-${tag}` } });
    const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `logo-${label}-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
    return { orgId: org.id, token: sign(admin) };
  };
  A = await hospital('a');
  B = await hospital('b');
  const owner = await prisma.user.create({ data: { name: 'Owner', email: `logo-owner-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  ownerToken = sign(owner);
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (skip) return;
  failPuts = false;
  await app.close();
  await prisma.$disconnect();
  bucket.close();
});

const ROUTES = [
  ['hospital admin', () => '/api/locations/org-logo', () => A.token],
  ['super admin', () => `/api/superadmin/organizations/${A.orgId}/logo`, () => ownerToken]
];

for (const [who, url, token] of ROUTES) {
  // Requirement changed (review 28 Dec 2026, owner policy 2026-12-05: nothing is deleted
  // automatically): the old file used to be removed at once, so every screen still holding its
  // address (top bar, supervisors' phones) showed no logo. It is now kept.
  test(`${who}: a new logo replaces the old one, and the old file stays in the bucket for screens still showing it`, { skip }, async () => {
    const first = await upload(url(), token(), PNG());
    assert.equal(first.statusCode, 200, first.body);
    const old = await logoOf(A.orgId);
    const res = await upload(url(), token(), PNG());
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().logoUrl, await logoOf(A.orgId));
    assert.notEqual(res.json().logoUrl, old);
    assert.ok(!wasDeleted(old), 'old logo kept');
    assert.ok(!wasDeleted(res.json().logoUrl), 'new logo kept');
  });

  test(`${who}: when the bucket refuses the new logo, the old logo stays (file and database)`, { skip }, async () => {
    const ok = await upload(url(), token(), PNG());
    assert.equal(ok.statusCode, 200, ok.body);
    const old = await logoOf(A.orgId);
    failPuts = true;
    let res;
    try { res = await upload(url(), token(), PNG()); } finally { failPuts = false; }
    assert.ok(res.statusCode >= 500, `${res.statusCode} ${res.body}`);
    assert.equal(await logoOf(A.orgId), old, 'database still points at the old logo');
    assert.ok(!wasDeleted(old), 'old logo file still in the bucket');
  });
}

test('super admin: an SVG with a script is refused, as on the admin route; logo unchanged', { skip }, async () => {
  const old = await logoOf(A.orgId);
  const svg = { name: 'logo.svg', type: 'image/svg+xml', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>') };
  for (const [, url, token] of ROUTES) {
    const res = await upload(url(), token(), svg);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().error, 'SVG files must not contain scripts or event handlers');
  }
  assert.equal(await logoOf(A.orgId), old);
});

test('hospital wall: an admin cannot change another hospital\'s logo', { skip }, async () => {
  const aBefore = await logoOf(A.orgId);
  // (owner review 29 Dec 2026: a request naming another hospital is refused, no longer served from the sign-in's own hospital)
  const bBefore = await logoOf(B.orgId);
  const named = await upload('/api/locations/org-logo', B.token, PNG(), { 'x-org-id': A.orgId });
  assert.equal(named.statusCode, 403, named.body);
  assert.equal(await logoOf(A.orgId), aBefore, 'hospital A untouched');
  assert.equal(await logoOf(B.orgId), bBefore, 'hospital B untouched');
  const res = await upload('/api/locations/org-logo', B.token, PNG());
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await logoOf(A.orgId), aBefore, 'hospital A untouched');
  assert.equal(await logoOf(B.orgId), res.json().logoUrl, 'only its own hospital changed');
  assert.ok(res.json().logoUrl.startsWith(`/images/uploads/${B.orgId}/`));
  const sa = await upload(`/api/superadmin/organizations/${A.orgId}/logo`, B.token, PNG());
  assert.equal(sa.statusCode, 403);
  assert.equal(await logoOf(A.orgId), aBefore);
});

'use strict';

// Hospital details on the Settings page (owner 2026-12-28): a hospital's admins keep its
// contact phone, e-mail and address and its logo up to date themselves, without asking the
// owner. Like every setting: password asked again, each change kept in the audit log, the
// hospital's own row only. The name, web address (slug), type, modules and attendance rules
// stay with the owner (super admin).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const PASSWORD = 'Details-pass-1';
let prisma, app, fakeS3, png;
let orgA, orgB;
const tokens = {};

const call = (method, url, who, { body, confirm, orgHeader } = {}) => app.inject({
  method, url, payload: body,
  headers: {
    authorization: `Bearer ${tokens[who]}`,
    ...(confirm ? { 'x-confirm-token': confirm } : {}),
    ...(orgHeader ? { 'x-org-id': orgHeader } : {})
  }
});
const confirmToken = async (who, extra) => {
  const res = await call('POST', '/api/settings/confirm-password', who, { body: { password: PASSWORD }, ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().confirmToken;
};
const orgRow = (id) => prisma.organization.findUnique({ where: { id }, select: { name: true, slug: true, type: true, phone: true, email: true, address: true, logoUrl: true, enabledModules: true } });
const uploadLogo = (who, confirm) => {
  const boundary = `----hd${crypto.randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`),
    png, Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);
  return app.inject({
    method: 'POST', url: '/api/locations/org-logo', payload,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${tokens[who]}`, ...(confirm ? { 'x-confirm-token': confirm } : {}) }
  });
};

before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  png = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#1a7f64' } }).png().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const hash = await require('bcrypt').hash(PASSWORD, 4);
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const user = (orgId, role, name) => prisma.user.create({ data: { orgId, name, role, email: `hd-${name.replace(/\W/g, '')}-${tag}@example.invalid`, passwordHash: hash } });
  orgA = await prisma.organization.create({ data: { name: 'Details Hospital A', slug: `hd-a-${tag}`, phone: '020-1111', email: 'front@a.example.invalid', address: 'Old Road 1' } });
  orgB = await prisma.organization.create({ data: { name: 'Details Hospital B', slug: `hd-b-${tag}`, phone: '020-2222' } });
  const users = { adminA: await user(orgA.id, 'ADMIN', 'Admin A'), adminB: await user(orgB.id, 'ADMIN', 'Admin B'), supA: await user(orgA.id, 'SUPERVISOR', 'Sup A') };
  for (const [name, u] of Object.entries(users)) tokens[name] = jwt.sign({ userId: u.id, orgId: u.orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('the Settings answer brings the hospital\'s details (fields added, settings unchanged)', { skip }, async () => {
  const res = await call('GET', '/api/settings', 'adminA');
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(Array.isArray(res.json().groups));
  assert.deepEqual(res.json().hospital, { name: 'Details Hospital A', logoUrl: null, phone: '020-1111', email: 'front@a.example.invalid', address: 'Old Road 1' });
});

test('changing the details needs the password again; nothing changes without it', { skip }, async () => {
  const before = await orgRow(orgA.id);
  const res = await call('PATCH', '/api/settings/hospital-details', 'adminA', { body: { phone: '020-9999' } });
  assert.equal(res.statusCode, 403, res.body);
  assert.equal(res.json().code, 'CONFIRM_REQUIRED');
  assert.deepEqual(await orgRow(orgA.id), before);
});

test('an admin changes phone, e-mail and address; one audit row keeps old -> new of what changed', { skip }, async () => {
  const confirm = await confirmToken('adminA');
  const res = await call('PATCH', '/api/settings/hospital-details', 'adminA', { confirm, body: { phone: '020-3333', email: 'desk@a.example.invalid', address: 'Old Road 1' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { name: 'Details Hospital A', logoUrl: null, phone: '020-3333', email: 'desk@a.example.invalid', address: 'Old Road 1' });
  const row = await prisma.auditLog.findFirst({ where: { orgId: orgA.id, action: 'hospital_details_changed' }, orderBy: { createdAt: 'desc' } });
  assert.deepEqual([row.oldValue, row.newValue], [{ phone: '020-1111', email: 'front@a.example.invalid' }, { phone: '020-3333', email: 'desk@a.example.invalid' }]);
  assert.equal(row.actorType, 'admin');
  // An empty e-mail clears it, as on the super admin's form.
  const cleared = await call('PATCH', '/api/settings/hospital-details', 'adminA', { confirm, body: { email: '' } });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal((await orgRow(orgA.id)).email, null);
});

test('the owner\'s fields (name, web address, type, modules) and bad values are refused; nothing changes', { skip }, async () => {
  const confirm = await confirmToken('adminA');
  const before = await orgRow(orgA.id);
  for (const body of [{ name: 'Renamed' }, { slug: 'taken-over' }, { type: 'HOTEL' }, { enabledModules: ['hk'] }, { email: 'not-an-email' }, { phone: '1'.repeat(21) }, { address: 'x'.repeat(501) }]) {
    const res = await call('PATCH', '/api/settings/hospital-details', 'adminA', { confirm, body });
    assert.equal(res.statusCode, 400, `${JSON.stringify(body).slice(0, 40)} -> ${res.statusCode}`);
  }
  assert.deepEqual(await orgRow(orgA.id), before);
});

test('supervisors cannot change hospital details', { skip }, async () => {
  const before = await orgRow(orgA.id);
  const res = await call('PATCH', '/api/settings/hospital-details', 'supA', { body: { phone: '1' } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(await orgRow(orgA.id), before);
});

// (owner review 29 Dec 2026: a request naming another hospital is refused, no longer served from the sign-in's own hospital)
test('hospital wall: another hospital\'s admin naming this hospital is refused; their own hospital stays theirs', { skip }, async () => {
  const a = await orgRow(orgA.id);
  const b = await orgRow(orgB.id);
  const confirm = await confirmToken('adminB');
  const res = await call('PATCH', '/api/settings/hospital-details', 'adminB', { confirm, orgHeader: orgA.id, body: { phone: '020-4444' } });
  assert.equal(res.statusCode, 403, res.body);
  assert.deepEqual(await orgRow(orgA.id), a, 'hospital A untouched');
  assert.deepEqual(await orgRow(orgB.id), b, 'hospital B untouched');
  const settingsA = await call('GET', '/api/settings', 'adminB', { orgHeader: orgA.id });
  assert.equal(settingsA.statusCode, 403);
  assert.ok(!settingsA.body.includes('Details Hospital'), 'no hospital named in the refusal');
  const own = await call('PATCH', '/api/settings/hospital-details', 'adminB', { confirm: await confirmToken('adminB'), body: { phone: '020-4444' } });
  assert.equal(own.statusCode, 200, own.body);
  assert.deepEqual(await orgRow(orgA.id), a, 'hospital A untouched');
  assert.equal((await orgRow(orgB.id)).phone, '020-4444');
});

test('the logo upload also needs the password again; with it the logo changes and is kept in the audit log', { skip }, async () => {
  const before = (await orgRow(orgA.id)).logoUrl;
  const refused = await uploadLogo('adminA');
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(refused.json().code, 'CONFIRM_REQUIRED');
  assert.equal((await orgRow(orgA.id)).logoUrl, before);
  const ok = await uploadLogo('adminA', await confirmToken('adminA'));
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await orgRow(orgA.id)).logoUrl, ok.json().logoUrl);
  assert.ok(await prisma.auditLog.findFirst({ where: { orgId: orgA.id, action: 'organization_logo_updated' } }));
});

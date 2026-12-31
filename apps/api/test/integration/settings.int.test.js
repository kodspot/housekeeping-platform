'use strict';

// Hospital settings (owner decision 2026-12-07): each hospital can switch features to suit
// how it works. Every setting has a safe default; only the hospital's admins and the super
// admin may change one, never supervisors. A change needs the password again (valid 15
// minutes, as GitHub "sudo mode" and the OWASP authentication cheat sheet advise), and is
// kept in a history from which the previous value can be restored.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const PASSWORD = 'Settings-pass-1';
const KEY = 'supervisor.floorCheckInRequired';
let prisma, app, jwt;
let orgA, orgB, adminA, adminA2, adminB, supA, superAdmin;
const tokens = {};

const call = (method, url, who, { body, confirm, orgHeader, ip } = {}) => app.inject({
  method, url,
  payload: body,
  remoteAddress: ip || '198.51.100.7',
  headers: {
    authorization: `Bearer ${tokens[who] || who}`,
    ...(confirm ? { 'x-confirm-token': confirm } : {}),
    ...(orgHeader ? { 'x-org-id': orgHeader } : {})
  }
});
const confirmToken = async (who, extra) => {
  const res = await call('POST', '/api/settings/confirm-password', who, { body: { password: PASSWORD }, ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().confirmToken;
};
const setting = (body, key = KEY) => body.groups.flatMap((g) => g.settings).find((s) => s.key === key);

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  jwt = require('jsonwebtoken');
  const hash = await require('bcrypt').hash(PASSWORD, 4);
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const user = (orgId, role, name) => prisma.user.create({ data: { orgId, name, role, email: `${name.replace(/\W/g, '')}-${tag}@example.invalid`, passwordHash: hash } });
  orgA = await prisma.organization.create({ data: { name: 'Settings Hospital A', slug: `set-a-${tag}` } });
  orgB = await prisma.organization.create({ data: { name: 'Settings Hospital B', slug: `set-b-${tag}` } });
  adminA = await user(orgA.id, 'ADMIN', 'Admin A');
  adminA2 = await user(orgA.id, 'ADMIN', 'Admin A Two');
  adminB = await user(orgB.id, 'ADMIN', 'Admin B');
  supA = await user(orgA.id, 'SUPERVISOR', 'Sup A');
  superAdmin = await user(null, 'SUPER_ADMIN', 'Owner');
  for (const [name, u] of Object.entries({ adminA, adminA2, adminB, supA, superAdmin })) {
    tokens[name] = jwt.sign({ userId: u.id, orgId: u.orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  }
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
});

test('a hospital that changed nothing sees every setting at its default', { skip }, async () => {
  const res = await call('GET', '/api/settings', 'adminA');
  assert.equal(res.statusCode, 200, res.body);
  const s = setting(res.json());
  assert.equal(s.value, false);
  assert.equal(s.isDefault, true);
  assert.ok(s.label && s.group);
});

test('supervisors can neither see nor change settings', { skip }, async () => {
  assert.equal((await call('GET', '/api/settings', 'supA')).statusCode, 403);
  assert.equal((await call('POST', '/api/settings/confirm-password', 'supA', { body: { password: PASSWORD } })).statusCode, 403);
  assert.equal((await call('PUT', `/api/settings/${KEY}`, 'supA', { body: { value: true } })).statusCode, 403);
});

test('a change needs the password again', { skip }, async () => {
  const res = await call('PUT', `/api/settings/${KEY}`, 'adminA', { body: { value: true } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, 'CONFIRM_REQUIRED');
  const wrong = await call('POST', '/api/settings/confirm-password', 'adminA', { body: { password: 'not-the-password' } });
  assert.equal(wrong.statusCode, 400, 'not 401: that would sign the admin out');
  assert.equal(wrong.json().code, 'WRONG_PASSWORD');
});

test('the password pass is not a login, and works only for the admin who got it', { skip }, async () => {
  const pass = await confirmToken('adminA');
  assert.equal((await call('GET', '/api/settings', pass)).statusCode, 401, 'not usable as a sign-in');
  const other = await call('PUT', `/api/settings/${KEY}`, 'adminA2', { body: { value: true }, confirm: pass });
  assert.equal(other.statusCode, 403);
  assert.equal(other.json().code, 'CONFIRM_REQUIRED');
});

test('wrong values and unknown settings are refused', { skip }, async () => {
  const pass = await confirmToken('adminA');
  assert.equal((await call('PUT', `/api/settings/${KEY}`, 'adminA', { body: { value: 'yes' }, confirm: pass })).statusCode, 400);
  assert.equal((await call('PUT', '/api/settings/supervisor.floorCheckInSelfie', 'adminA', { body: { value: 'SOMETIMES' }, confirm: pass })).statusCode, 400);
  assert.equal((await call('PUT', '/api/settings/no.such.setting', 'adminA', { body: { value: true }, confirm: pass })).statusCode, 404);
});

test('a change is saved with its history, and the previous value can be restored', { skip }, async () => {
  const pass = await confirmToken('adminA');
  const put = await call('PUT', `/api/settings/${KEY}`, 'adminA', { body: { value: true }, confirm: pass });
  assert.equal(put.statusCode, 200, put.body);
  const after1 = setting((await call('GET', '/api/settings', 'adminA')).json());
  assert.equal(after1.value, true);
  assert.equal(after1.isDefault, false);
  assert.equal(after1.changedBy, 'Admin A');

  // Restore = put the previous value back (same password pass, still within 15 minutes).
  assert.equal((await call('PUT', `/api/settings/${KEY}`, 'adminA', { body: { value: false }, confirm: pass })).statusCode, 200);
  const hist = await call('GET', `/api/settings/${KEY}/history`, 'adminA');
  assert.equal(hist.statusCode, 200);
  const rows = hist.json().history;
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.oldValue, r.newValue, r.by]), [[true, false, 'Admin A'], [false, true, 'Admin A']]);
});

test('hospital wall: another hospital neither sees nor changes these settings', { skip }, async () => {
  const pass = await confirmToken('adminA');
  await call('PUT', `/api/settings/${KEY}`, 'adminA', { body: { value: true }, confirm: pass });
  assert.equal(setting((await call('GET', '/api/settings', 'adminB')).json()).value, false);
  assert.deepEqual((await call('GET', `/api/settings/${KEY}/history`, 'adminB')).json().history, []);
  // Admin B naming hospital A changes neither hospital
  // (owner review 29 Dec 2026: a request naming another hospital is refused, no longer served from the sign-in's own hospital).
  const passB = await confirmToken('adminB');
  const named = await call('PUT', `/api/settings/${KEY}`, 'adminB', { body: { value: true }, confirm: passB, orgHeader: orgA.id });
  assert.equal(named.statusCode, 403, named.body);
  assert.equal(setting((await call('GET', '/api/settings', 'adminB')).json()).value, false);
  assert.equal(setting((await call('GET', '/api/settings', 'adminA')).json()).value, true);
});

test('the super admin changes a chosen hospital, and must choose one first', { skip }, async () => {
  const pass = await confirmToken('superAdmin');
  const none = await call('GET', '/api/settings', 'superAdmin');
  assert.equal(none.statusCode, 400);
  const put = await call('PUT', `/api/settings/${KEY}`, 'superAdmin', { body: { value: false }, confirm: pass, orgHeader: orgA.id });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(setting((await call('GET', '/api/settings', 'adminA')).json()).value, false);
  assert.equal(setting((await call('GET', '/api/settings', 'adminA')).json()).changedBy, 'Owner');
});

// The owner signs in with the admin key only, so the owner confirms a change with it (review 28 Dec 2026).
test('the super admin confirms with the admin key; a wrong key or a hospital admin typing it is refused', { skip }, async () => {
  const ask = (who, password, ip) => call('POST', '/api/settings/confirm-password', who, { body: { password }, ip });
  const good = await ask('superAdmin', process.env.ADMIN_KEY, '10.70.0.1');
  assert.equal(good.statusCode, 200, good.body);
  const put = await call('PUT', `/api/settings/${KEY}`, 'superAdmin', { body: { value: true }, confirm: good.json().confirmToken, orgHeader: orgA.id });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal((await ask('superAdmin', process.env.ADMIN_KEY + 'x', '10.70.0.2')).statusCode, 400);
  assert.equal((await ask('adminA', process.env.ADMIN_KEY, '10.70.0.3')).statusCode, 400);
});

test('a password pass from before a password change no longer works', { skip }, async () => {
  const pass = await confirmToken('adminA2');
  await new Promise((r) => setTimeout(r, 1100));
  await prisma.user.update({ where: { id: adminA2.id }, data: { tokenInvalidBefore: new Date() } });
  tokens.adminA2 = jwt.sign({ userId: adminA2.id, orgId: orgA.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const res = await call('PUT', `/api/settings/${KEY}`, 'adminA2', { body: { value: true }, confirm: pass });
  assert.equal(res.statusCode, 403);
});

test('a new hospital starts with floor check-in on', { skip }, async () => {
  const res = await call('POST', '/api/superadmin/organizations', 'superAdmin', { body: { name: `New Hospital ${crypto.randomUUID().slice(0, 6)}` } });
  assert.ok(res.statusCode < 300, res.body);
  const org = res.json().organization || res.json();
  const s = setting((await call('GET', '/api/settings', 'superAdmin', { orgHeader: org.id })).json());
  assert.equal(s.value, true);
});

test('wrong passwords are limited: 5 tries per 15 minutes', { skip }, async () => {
  const codes = [];
  for (let i = 0; i < 6; i++) {
    codes.push((await call('POST', '/api/settings/confirm-password', 'adminB', { body: { password: 'guess-' + i }, ip: '198.51.100.99' })).statusCode);
  }
  assert.deepEqual(codes.slice(0, 5), [400, 400, 400, 400, 400]);
  assert.equal(codes[5], 429);
});

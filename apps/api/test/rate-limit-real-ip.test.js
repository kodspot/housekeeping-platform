'use strict';

// Bug S11: Caddy forwarded the visitor's address with its port ("1.2.3.4:51234"), so every
// new connection got a fresh allowance and per-address limits did nothing. With the real
// address, everyone on one hospital Wi-Fi (or behind a mobile network's shared address)
// shares it, so each limit must count per account, room or link as well (and photos per
// user, bug S8), or innocent people would block each other.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});
const jwt = require('jsonwebtoken');

const HOSPITAL_WIFI = '203.0.113.7';

async function buildApp(register) {
  const app = require('fastify')({ logger: false });
  await require('../src/plugins/security').registerSecurityPlugins(app);
  await require('../src/plugins/content').registerContentPlugins(app);
  await register(app);
  await app.ready();
  return app;
}
const statuses = async (app, requests) => {
  const out = [];
  for (const r of requests) out.push((await app.inject({ remoteAddress: HOSPITAL_WIFI, ...r })).statusCode);
  return out;
};

test('Caddy forwards the visitor address without its port', () => {
  const caddy = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'infrastructure', 'Caddyfile'), 'utf8');
  assert.doesNotMatch(caddy, /header_up X-(Real-IP|Forwarded-For) \{remote\}/, 'IP plus port gives every connection a fresh allowance');
  assert.match(caddy, /header_up X-Forwarded-For \{remote_host\}/);
  assert.match(caddy, /header_up X-Real-IP \{remote_host\}/);
});

test('photos are counted per signed-in user, not per hospital network (S8)', async () => {
  process.env.RATE_LIMIT_MAX = '3';
  const app = await buildApp((a) => a.get('/api/images/*', async () => ({ ok: true })));
  const t = (userId) => jwt.sign({ userId, orgId: 'org', role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const img = (token) => ({ method: 'GET', url: `/api/images/uploads/org/a.webp?token=${token}` });
  const asha = t('user-asha');
  assert.deepEqual(await statuses(app, [img(asha), img(asha), img(asha), img(asha)]), [200, 200, 200, 429], 'one user still has a limit');
  assert.deepEqual(await statuses(app, [img(t('user-ravi'))]), [200], 'a colleague on the same Wi-Fi is not blocked');
  await app.close();
  delete process.env.RATE_LIMIT_MAX;
});

test('login tries are counted per account, so colleagues on one network do not lock each other out', async () => {
  const app = await buildApp((a) => a.register(require('../src/routes/auth'), { prefix: '/api' }));
  const login = (email) => ({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'wrong-password' } });
  const asha = await statuses(app, Array.from({ length: 11 }, () => login('asha@hospital.example')));
  assert.equal(asha[10], 429, 'the 11th try for one account is refused');
  assert.notEqual((await statuses(app, [login('ravi@hospital.example')]))[0], 429, 'another account on the same network still gets its tries');
  assert.equal((await statuses(app, [login('ASHA@hospital.example')]))[0], 429, 'the same account in capitals is the same account');
  await app.close();
});

// Bug S13: per-room / per-code keys give a script a fresh allowance for every made-up code, so
// all public routes also share one allowance per address, counted before any body is read.
test('one address has one allowance across all public routes, whatever codes it sends', async () => {
  const app = await buildApp((a) => a.register(require('../src/routes/public'), { prefix: '/api' }));
  const madeUp = (i) => ({ method: 'GET', url: `/api/public/attendance/workers?locationCode=${'Z'.repeat(25)}${i}` });
  const out = await statuses(app, Array.from({ length: 301 }, (_, i) => madeUp(i)));
  assert.ok(out.slice(0, 300).every((s) => s === 400), 'each made-up code is refused as invalid');
  assert.equal(out[300], 429, 'the 301st public request from one address in a minute is refused');
  const other = await app.inject({ remoteAddress: '198.51.100.9', ...madeUp(0) });
  assert.equal(other.statusCode, 400, 'another address is not affected');
  await app.close();
});

test('complaints are counted per room, so visitors on one network can report different rooms', async () => {
  const app = await buildApp((a) => a.register(require('../src/routes/public'), { prefix: '/api' }));
  const complain = (locationId) => ({ method: 'POST', url: '/api/public/complaint', payload: { locationId, issueType: 'OTHER' } });
  const roomA = '11111111-1111-4111-8111-111111111111';
  const roomB = '22222222-2222-4222-8222-222222222222';
  const a = await statuses(app, Array.from({ length: 6 }, () => complain(roomA)));
  assert.equal(a[5], 429, 'the 6th complaint about one room in 15 minutes is refused');
  assert.notEqual((await statuses(app, [complain(roomB)]))[0], 429, 'another room from the same network is not blocked');
  await app.close();
});

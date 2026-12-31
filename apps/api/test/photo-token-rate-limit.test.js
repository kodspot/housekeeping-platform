'use strict';

// M32: photos now carry a photo token (lib/photo-token.js). Like the full sign-in before
// (bug S8), it must be counted per user, not per hospital network, or every phone on one
// hospital Wi-Fi shares one allowance. A photo token sent as a sign-in to another API gives
// no per-user allowance (that API refuses it anyway).

const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
  RATE_LIMIT_MAX: '3'
});
const { photoTokenFields } = require('../src/lib/photo-token');

const WIFI = '203.0.113.9';
const SIGN_IN_EXP = Math.floor(Date.now() / 1000) + 3600; // the photo token ends with its sign-in

test('photos with a photo token are counted per user, not per hospital network', async () => {
  const app = require('fastify')({ logger: false });
  await require('../src/plugins/security').registerSecurityPlugins(app);
  app.get('/api/images/*', async () => ({ ok: true }));
  app.get('/api/other', async () => ({ ok: true }));
  await app.ready();
  const img = (userId) => ({ method: 'GET', url: `/api/images/uploads/org/a.webp?token=${photoTokenFields(userId, 'org', SIGN_IN_EXP).photoToken}`, remoteAddress: WIFI });
  const codes = async (reqs) => { const out = []; for (const r of reqs) out.push((await app.inject(r)).statusCode); return out; };
  assert.deepEqual(await codes([img('user-asha'), img('user-asha'), img('user-asha'), img('user-asha')]), [200, 200, 200, 429], 'one user still has a limit');
  assert.deepEqual(await codes([img('user-ravi')]), [200], 'a colleague on the same Wi-Fi is not blocked');
  const asBearer = { method: 'GET', url: '/api/other', remoteAddress: WIFI, headers: { authorization: `Bearer ${photoTokenFields('user-meena', 'org', SIGN_IN_EXP).photoToken}` } };
  const anonymous = { method: 'GET', url: '/api/other', remoteAddress: WIFI };
  assert.deepEqual(await codes([anonymous, anonymous, asBearer, asBearer]), [200, 200, 200, 429], 'counted with the address, not as user-meena');
  await app.close();
});

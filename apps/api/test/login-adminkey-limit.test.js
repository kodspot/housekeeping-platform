'use strict';

// Admin-key logins never read the e-mail, so the login limit (counted per address AND e-mail,
// bug S11) must not give a new allowance for every e-mail sent alongside an admin key.

const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

async function buildApp() {
  const app = require('fastify')({ logger: false });
  await require('../src/plugins/security').registerSecurityPlugins(app);
  await require('../src/plugins/content').registerContentPlugins(app);
  await app.register(require('../src/routes/auth'), { prefix: '/api' });
  await app.ready();
  return app;
}
const send = (app, remoteAddress, payload) =>
  app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, payload }).then((r) => r.statusCode);

test('admin-key tries from one address share one allowance, whatever e-mail comes with them', async () => {
  const app = await buildApp();
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push(await send(app, '203.0.113.20', { adminKey: `wrong-${i}`, email: `x${i}@example.com` }));
  assert.ok(codes.slice(0, 10).every((c) => c === 401), `first 10 are wrong keys: ${codes}`);
  assert.equal(codes[10], 429, 'the 11th admin-key try from one address is refused');
  assert.notEqual(await send(app, '203.0.113.20', { email: 'asha@hospital.example', password: 'wrong-password' }), 429,
    'staff signing in with e-mail and password on the same network keep their own tries');
  assert.notEqual(await send(app, '198.51.100.20', { adminKey: 'wrong-x' }), 429, 'another address is not affected');
  await app.close();
});

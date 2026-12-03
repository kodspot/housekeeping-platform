'use strict';

// Each signed-in user must have their own request allowance. It used to be keyed on
// the first 40 characters of the login token, which are identical for every user, so
// all users of all hospitals shared one allowance and could lock each other out.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
  RATE_LIMIT_MAX: '3', RATE_LIMIT_WINDOW: '60000'
});

const jwt = require('jsonwebtoken');
const Fastify = require('fastify');
const { registerSecurityPlugins } = require('../src/plugins/security');

const token = (userId, extra = {}) => jwt.sign({ userId, orgId: 'org', role: 'SUPERVISOR', ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
let app;
const hit = async (bearer, remoteAddress) => {
  const res = await app.inject({ method: 'GET', url: '/ping', remoteAddress, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
  return res.statusCode;
};

before(async () => {
  app = Fastify();
  await registerSecurityPlugins(app);
  app.get('/ping', async () => ({ ok: true }));
  await app.ready();
});
after(() => app.close());

test('one busy user does not use up another user\'s allowance', async () => {
  const asha = token('user-asha');
  assert.deepEqual([await hit(asha, '198.51.100.1'), await hit(asha, '198.51.100.1'), await hit(asha, '198.51.100.1'), await hit(asha, '198.51.100.1')], [200, 200, 200, 429]);
  assert.equal(await hit(token('user-ravi'), '198.51.100.1'), 200, 'a different user, even on the same hospital network, is not blocked');
});

test('a user\'s allowance is theirs across logins and networks', async () => {
  const first = token('user-meena', { jti: 'login-1' });
  const second = token('user-meena', { jti: 'login-2' });
  assert.deepEqual([await hit(first, '198.51.100.2'), await hit(second, '198.51.100.3'), await hit(first, '198.51.100.4'), await hit(second, '198.51.100.5')], [200, 200, 200, 429]);
});

test('a made-up or wrongly signed token earns no allowance of its own', async () => {
  const forged = jwt.sign({ userId: 'user-forged' }, 'not-the-real-secret');
  const codes = [await hit('made-up-1', '198.51.100.9'), await hit('made-up-2', '198.51.100.9'), await hit(forged, '198.51.100.9'), await hit('made-up-3', '198.51.100.9')];
  assert.deepEqual(codes, [200, 200, 200, 429], 'counted against the address instead');
  assert.equal(await hit(null, '198.51.100.9'), 429, 'the same address without any token is in the same count');
});

'use strict';

// Bug S16: every page address, also a made-up hospital address, ran a database look-up and had
// no request limit at all, so one script could load the database every hospital shares.
// A hospital address's answer is now remembered for a minute (also "no such hospital"), and the
// page routes share one generous allowance per address.

const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const { prisma } = require('../src/lib/prisma');
let lookups = 0;
prisma.organization.findUnique = async ({ where }) => {
  lookups++;
  return where.slug === 'city' ? { id: 'org-city', status: 'ACTIVE', enabledModules: ['hk'] } : null;
};

async function buildApp() {
  const app = require('fastify')({ logger: false });
  await require('../src/plugins/content').registerContentPlugins(app);
  app.register(require('../src/routes/pages'));
  await app.ready();
  return app;
}

test('a hospital address is looked up once a minute, also when it does not exist', async () => {
  const app = await buildApp();
  lookups = 0;
  for (let i = 0; i < 50; i++) {
    assert.equal((await app.inject({ url: '/no-such-hospital/hk/admin-login', remoteAddress: `198.51.100.${i}` })).statusCode, 404);
  }
  assert.equal(lookups, 1, 'made-up address: one look-up');
  for (let i = 0; i < 20; i++) assert.equal((await app.inject({ url: '/city/hk/admin-login' })).statusCode, 200);
  assert.equal(lookups, 2, 'a real hospital: one more look-up');
  await app.close();
});

test('page routes share one allowance per address', async () => {
  const app = await buildApp();
  let last;
  for (let i = 0; i <= 1200; i++) last = await app.inject({ url: '/no-such-hospital', remoteAddress: '203.0.113.7' });
  assert.equal(last.statusCode, 429, 'the 1201st page request from one address in a minute is refused');
  assert.equal((await app.inject({ url: '/city', remoteAddress: '203.0.113.8' })).statusCode, 200, 'another address is not affected');
  await app.close();
});

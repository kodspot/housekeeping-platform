'use strict';

// Every API path the app serves is listed in test/routes.snapshot.txt. A refactor
// that drops, renames or adds a path by accident fails here. When a change is
// intended, regenerate the list and commit it with the change:
//   UPDATE_ROUTES=1 npm test -- test/routes-snapshot.test.js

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

const SNAPSHOT = path.join(__dirname, 'routes.snapshot.txt');

test('the app serves exactly the listed API paths', async () => {
  const app = require('fastify')({ logger: false });
  const routes = [];
  app.addHook('onRoute', (r) => {
    const methods = [].concat(r.method).filter((m) => m !== 'HEAD');
    for (const m of methods) routes.push(`${m} ${r.url}`);
  });
  const { registerSecurityPlugins } = require('../src/plugins/security');
  const { registerContentPlugins } = require('../src/plugins/content');
  const { registerRoutes } = require('../src/routes/register');
  await registerSecurityPlugins(app);
  await registerContentPlugins(app);
  registerRoutes(app);
  await app.ready();
  await app.close();

  const actual = [...new Set(routes)].sort().join('\n') + '\n';
  if (process.env.UPDATE_ROUTES === '1') fs.writeFileSync(SNAPSHOT, actual);
  const expected = fs.readFileSync(SNAPSHOT, 'utf8').replace(/\r\n/g, '\n');
  const missing = expected.split('\n').filter((l) => l && !actual.includes(l + '\n'));
  const added = actual.split('\n').filter((l) => l && !expected.includes(l + '\n'));
  assert.deepEqual({ missing, added }, { missing: [], added: [] },
    'API paths changed. If intended, run UPDATE_ROUTES=1 npm test -- test/routes-snapshot.test.js and commit the list.');
});

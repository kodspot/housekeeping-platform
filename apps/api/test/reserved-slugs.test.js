'use strict';

// Master audit M62: a hospital's address is /<slug>, so a slug equal to one of the app's own
// top-level paths (api, s, a, review, health, css, js...) would collide with a real address.
// The reserved list in routes/superadmin.js must cover every fixed first path segment the app
// serves and every folder in public/. A new top-level route or folder fails here until listed.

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

test('every top-level path and public folder is a reserved hospital address', async () => {
  const app = require('fastify')({ logger: false });
  const firsts = new Set();
  app.addHook('onRoute', (r) => {
    const seg = r.url.split('/')[1];
    // parameters, wildcards and file names (slugs have no dots) cannot be a hospital address
    if (seg && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(seg)) firsts.add(seg);
  });
  await require('../src/plugins/security').registerSecurityPlugins(app);
  await require('../src/plugins/content').registerContentPlugins(app);
  require('../src/routes/register').registerRoutes(app);
  await app.ready();
  await app.close();

  const publicDir = path.join(__dirname, '..', 'public');
  for (const e of fs.readdirSync(publicDir, { withFileTypes: true })) if (e.isDirectory()) firsts.add(e.name);

  const { RESERVED_SLUGS } = require('../src/routes/superadmin');
  assert.ok(RESERVED_SLUGS instanceof Set, 'superadmin.js exports its reserved list');
  for (const word of ['api', 'health', 's', 'a', 'review', 'css', 'js']) assert.ok(firsts.has(word), `${word} found among the app's paths`);
  const missing = [...firsts].filter((w) => !RESERVED_SLUGS.has(w)).sort();
  assert.deepEqual(missing, [], 'add these to RESERVED_SLUGS in routes/superadmin.js');
});

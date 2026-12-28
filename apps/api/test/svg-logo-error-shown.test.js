'use strict';

// Review shared-svg-logo-error-hidden: an SVG logo the image library cannot read is refused with
// 400 "This SVG could not be read as a picture. Use a PNG or JPEG logo." (src/lib/r2.js), but in
// production mode (dev and production both run NODE_ENV=production) the error handler answered
// "Internal server error" / "Something went wrong", so the admin could not tell what to do.
// Errors made for the person (expose, as http-errors marks them) keep their words; every other
// error still hides its message in production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  ERROR_LOG_DIR: require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'svg-logo-error-')),
  NODE_ENV: 'production',
  APP_URL: 'http://127.0.0.1:1',
  DATA_ENCRYPTION_KEY: '0'.repeat(64), // test-only value; production mode refuses to start without one
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
  SLACK_WEBHOOK_URL: '', ALERT_TELEGRAM_BOT_TOKEN: '', ALERT_WEBHOOK_URL: ''
});

const auditPath = require.resolve('../src/lib/audit');
const auditStub = new Module(auditPath, module);
auditStub.filename = auditPath;
auditStub.loaded = true;
auditStub.exports = { audit: () => {}, auditCtx: () => ({ orgId: null, actorType: 'unknown' }) };
require.cache[auditPath] = auditStub;

const { registerErrorHandlers } = require('../src/errors');
const { uploadToR2 } = require('../src/lib/r2');

let app;
before(async () => {
  assert.equal(require('../src/config/env').isProduction, true, 'runs in production mode');
  app = require('fastify')({ logger: false });
  registerErrorHandlers(app);
  // The same call the logo routes make (lib/org-logo.js), with a text file named .svg.
  app.get('/logo', async () => uploadToR2(Buffer.from('hello'), 'image/svg+xml', 'org-1'));
  app.get('/bad-request', async () => { const e = new Error('select * from "User" where x = 1'); e.statusCode = 400; throw e; });
  app.get('/broken', async () => { throw new Error('connection string postgres://secret'); });
  await app.ready();
});
after(() => app.close());

test('an unreadable SVG logo: the person reads what to do, in production mode too', async () => {
  const res = await app.inject({ method: 'GET', url: '/logo' });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error, 'This SVG could not be read as a picture. Use a PNG or JPEG logo.');
});

test('other errors still hide their words in production mode (unchanged)', async () => {
  const bad = await app.inject({ method: 'GET', url: '/bad-request' });
  assert.equal(bad.statusCode, 400);
  assert.deepEqual(bad.json(), { error: 'Internal server error', message: 'Something went wrong' });
  const broken = await app.inject({ method: 'GET', url: '/broken' });
  assert.equal(broken.statusCode, 500);
  assert.deepEqual(broken.json(), { error: 'Internal server error', message: 'Something went wrong' });
});

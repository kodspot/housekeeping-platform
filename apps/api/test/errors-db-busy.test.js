'use strict';

// Load check L5: a transaction that found no database connection free in time (Prisma P2028)
// is a busy moment, not a broken server, and nothing was saved. It answers 503 with Retry-After,
// which the pages already treat as "database busy, try again" (public/js/app.js) and the phone
// outbox retries, instead of 500 (the same answer auth.js gives for a busy database).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Error log in a temporary folder, not the repo's data/logs (as errors-redaction.test.js).
Object.assign(process.env, {
  ERROR_LOG_DIR: require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'errors-db-busy-')),
  NODE_ENV: 'test',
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

let app;
before(async () => {
  app = require('fastify')({ logger: false });
  registerErrorHandlers(app);
  app.get('/fail/:code', async (request) => {
    const err = new Error('pool busy');
    err.code = request.params.code;
    throw err;
  });
  await app.ready();
});
after(() => app.close());

test('P2028 (transaction found no connection free in time) answers 503 with Retry-After', async () => {
  const res = await app.inject({ method: 'GET', url: '/fail/P2028' });
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['retry-after'], '5');
  assert.deepEqual(res.json(), { error: 'Service temporarily unavailable', message: 'Please try again in a moment.' });
});

test('other database errors still answer 500', async () => {
  const res = await app.inject({ method: 'GET', url: '/fail/P2025' });
  assert.equal(res.statusCode, 500);
});

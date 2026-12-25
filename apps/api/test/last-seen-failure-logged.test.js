'use strict';

// Bug K1: authenticateJWT updates the login session's lastSeenAt in the background and
// swallowed a failure (.catch(() => {})), so a broken update was invisible. The failure
// is now logged as a warning in the app's redacted form, and the request still neither
// waits for the update nor fails because of it. Prisma is stubbed.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { Writable } = require('node:stream');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const USER = 'user-k1';
let failUpdate;
const fakePrisma = {
  user: { findUnique: async () => ({ id: USER, orgId: 'org-k1', role: 'ADMIN', isActive: true, name: 'A', email: 'a@example.invalid', tokenInvalidBefore: null }) },
  organization: { findUnique: async () => ({ status: 'ACTIVE', dataResetInProgress: false }) },
  // Stays pending until the test makes it fail, so the request cannot be waiting on it.
  loginSession: { updateMany: () => new Promise((_, reject) => { failUpdate = reject; }) }
};
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const jwt = require('jsonwebtoken');
const Fastify = require('fastify');
const { authenticateJWT } = require('../src/middleware/auth');

const lines = [];
const app = Fastify({ logger: { level: 'info', stream: new Writable({ write(c, _e, done) { lines.push(c.toString()); done(); } }) } });
app.get('/api/protected', { preHandler: authenticateJWT }, async (req) => ({ user: req.user.id }));
after(() => app.close());

test('a failed lastSeenAt update is logged (redacted) and the request still succeeds', async () => {
  const token = jwt.sign({ userId: USER }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const res = await app.inject({ method: 'GET', url: '/api/protected', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, 'answered while the update was still pending');
  assert.equal(typeof failUpdate, 'function', 'the update was started');

  failUpdate(new Error('connection lost for ravi.kumar@example.com +91 98765 43210'));
  await new Promise((resolve) => setImmediate(resolve));

  const warn = lines.map((l) => JSON.parse(l)).find((l) => l.level === 40);
  assert.ok(warn, 'the failure was logged as a warning');
  assert.match(warn.reason, /connection lost/);
  assert.equal(typeof warn.stack, 'string');
  assert.doesNotMatch(JSON.stringify(warn), /ravi\.kumar@example\.com|98765/, 'personal data removed');
});

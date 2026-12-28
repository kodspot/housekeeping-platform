'use strict';

// authenticateJWT and the image route must answer 401 only for real
// authentication failures, and 503 (session kept) when the database fails.
// Prisma is stubbed; tokens are signed with a test-only secret.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const state = {};
const poolTimeout = () => Object.assign(new Error('Timed out fetching a new connection from the connection pool.'), { name: 'PrismaClientKnownRequestError', code: 'P2024' });

const fakePrisma = {
  user: { findUnique: async () => { if (state.userError) throw state.userError; return state.user; } },
  organization: { findUnique: async () => { if (state.orgError) throw state.orgError; return state.org; } },
  loginSession: { updateMany: async () => ({ count: 0 }) }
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

const sign = (payload = {}, opts = { expiresIn: '1h' }) => jwt.sign({ userId: USER, orgId: ORG, role: 'ADMIN', ...payload }, process.env.JWT_SECRET, opts);
let app;

before(async () => {
  app = Fastify();
  app.get('/api/protected', { preHandler: authenticateJWT }, async (req) => ({ user: req.user.id }));
  app.register(require('../src/routes/images'), { prefix: '/api' });
  await app.ready();
});
after(async () => { await app.close(); });
beforeEach(() => {
  state.user = { id: USER, orgId: ORG, role: 'ADMIN', isActive: true, name: 'A', email: 'a@example.invalid', tokenInvalidBefore: null };
  state.org = { status: 'ACTIVE', dataResetInProgress: false };
  state.userError = null;
  state.orgError = null;
});

const call = (token) => app.inject({ method: 'GET', url: '/api/protected', headers: token ? { authorization: `Bearer ${token}` } : {} });

test('valid token passes', async () => {
  const res = await call(sign());
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().user, USER);
});

test('authentication failures are still 401', async () => {
  assert.equal((await call(null)).statusCode, 401, 'no token');
  assert.equal((await call(jwt.sign({ userId: USER }, 'wrong-secret'))).statusCode, 401, 'bad signature');
  assert.equal((await call('not-a-jwt')).statusCode, 401, 'malformed');
  assert.equal((await call(sign({}, { expiresIn: -10 }))).statusCode, 401, 'expired');
  assert.equal((await call(sign({}, { notBefore: 3600 }))).statusCode, 401, 'not yet valid');
  state.user = null;
  assert.equal((await call(sign())).statusCode, 401, 'unknown user');
  state.user = { ...state.user, id: USER, isActive: false };
  assert.equal((await call(sign())).statusCode, 401, 'inactive user');
});

test('a validly signed token without a user id is 401, not 503', async () => {
  // Prisma would throw a validation error for where: { id: undefined }.
  state.userError = Object.assign(new Error('Argument `where` needs at least one of `id`'), { name: 'PrismaClientValidationError' });
  const noUser = jwt.sign({ orgId: ORG, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await call(noUser)).statusCode, 401);
  assert.equal((await call(sign({ userId: 42 }))).statusCode, 401, 'non-string user id');
  const img = await app.inject({ method: 'GET', url: `/api/images/uploads/${ORG}/a.webp?token=${noUser}` });
  assert.equal(img.statusCode, 401);
});

test('token issued before a password change is rejected with 401', async () => {
  state.user.tokenInvalidBefore = new Date(Date.now() + 60000);
  const res = await call(sign());
  assert.equal(res.statusCode, 401);
  assert.match(res.json().error, /Session expired/);
});

test('inactive organisation is still 403', async () => {
  state.org = { status: 'SUSPENDED', dataResetInProgress: false };
  assert.equal((await call(sign())).statusCode, 403);
});

test('inactive organisation names itself (code ORG_INACTIVE), so the phone keeps records waiting', async () => {
  state.org = { status: 'SUSPENDED', dataResetInProgress: false };
  assert.deepEqual((await call(sign())).json(), { error: 'Organization is not active', code: 'ORG_INACTIVE' });
});

test('database pool timeout during user lookup is 503 with Retry-After, not 401', async () => {
  state.userError = poolTimeout();
  const res = await call(sign());
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['retry-after'], '5');
  assert.equal(res.json().error, 'Service temporarily unavailable');
});

test('database failure during organisation lookup is 503', async () => {
  state.orgError = new Error('Connection terminated unexpectedly');
  assert.equal((await call(sign())).statusCode, 503);
});

test('image route: bad token 401, database failure 503', async () => {
  const bad = await app.inject({ method: 'GET', url: `/api/images/uploads/${ORG}/a.webp?token=not-a-jwt` });
  assert.equal(bad.statusCode, 401);
  state.userError = poolTimeout();
  const down = await app.inject({ method: 'GET', url: `/api/images/uploads/${ORG}/a.webp?token=${sign()}` });
  assert.equal(down.statusCode, 503);
  assert.equal(down.headers['retry-after'], '5');
});

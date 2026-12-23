'use strict';

// /health (readiness) must reflect the database; /health/live must not.
// Prisma is stubbed.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

process.env.HEALTH_DB_TIMEOUT_MS = '200';

const state = {};
const fakePrisma = {
  $queryRaw: () => {
    if (state.mode === 'down') return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'P1001' }));
    if (state.mode === 'hang') return new Promise(() => {});
    return Promise.resolve([{ '?column?': 1 }]);
  }
};
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const Fastify = require('fastify');
let app;
before(async () => {
  app = Fastify();
  app.register(require('../src/routes/health'));
  app.register(require('../src/routes/health'), { prefix: '/api' });
  await app.ready();
});
after(async () => { await app.close(); });
beforeEach(() => { state.mode = 'up'; });

test('ready when the database answers', async () => {
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.database, 'connected');
  assert.ok(body.time && body.version);
});

test('503 when the database is down (previously 200 "degraded")', async () => {
  state.mode = 'down';
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 503);
  assert.deepEqual([res.json().status, res.json().database], ['unavailable', 'disconnected']);
});

test('503 "timeout" quickly when the database does not answer', async () => {
  state.mode = 'hang';
  const t0 = Date.now();
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().database, 'timeout');
  assert.ok(Date.now() - t0 < 2000, 'answers within the configured timeout, well inside Docker\'s 10 s');
});

test('liveness does not depend on the database', async () => {
  state.mode = 'down';
  for (const url of ['/health/live', '/api/health/live']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'ok');
  }
});

test('liveness says which commit is running (set at build by the deploy)', async () => {
  process.env.GIT_SHA = 'abc1234';
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/health/live' })).json().commit, 'abc1234');
  } finally { delete process.env.GIT_SHA; }
  assert.equal((await app.inject({ method: 'GET', url: '/api/health/live' })).json().commit, null);
});

test('also served under /api', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/health' })).statusCode, 200);
});

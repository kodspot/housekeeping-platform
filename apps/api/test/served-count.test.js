'use strict';

// /api/health/live says how many API requests the process answered since it started and how
// many with a server error, so the check after a deploy can prove the server was used and
// answered cleanly (the request log is not written at the log level dev and production run at).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath; stub.loaded = true; stub.exports = { prisma: { $queryRaw: async () => [{ ok: 1 }] } };
require.cache[prismaPath] = stub;
const { countServed, served } = require('../src/lib/served');

test('API requests and server errors are counted; health checks and pages are not', async () => {
  const app = require('fastify')({ logger: false });
  countServed(app);
  app.register(require('../src/routes/health'), { prefix: '/api' });
  app.get('/api/things', async () => ({ ok: true }));
  app.get('/api/things/:id', async (request, reply) => reply.code(404).send({ error: 'Not found' }));
  app.get('/api/boom', async () => { throw new Error('boom'); });
  app.get('/api/busy', async (request, reply) => reply.code(503).send({ error: 'Another report is being prepared. Please try again in a moment.' }));
  app.get('/some-page', async () => 'page');
  await app.ready();
  const before = served();
  for (const url of ['/api/things', '/api/things/7', '/api/boom', '/api/busy', '/api/health/live', '/api/health', '/some-page', '/api/nothing-here']) await app.inject({ method: 'GET', url });
  const after = served();
  assert.deepEqual([after.requests - before.requests, after.errors5xx - before.errors5xx, after.busy503 - before.busy503], [4, 1, 1], 'two answered, one server error, one "busy, try again" (counted on its own); a path that does not exist is not an API route');
  const live = (await app.inject({ method: 'GET', url: '/api/health/live' })).json();
  assert.deepEqual(live.served, after, 'the health answer carries the counts and does not count itself');
  await app.close();
});

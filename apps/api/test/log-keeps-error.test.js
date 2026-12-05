'use strict';

// Error logs must say why something failed. With the app's logger (pino), a call like
// logger.error('job failed:', err.message) prints only "job failed:" and drops the
// reason. This runs the background scheduler with a failing database through a real
// pino logger and checks the reason reaches the log line, without personal data.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Writable } = require('node:stream');
const pino = require('pino');

const failure = new Error('connection refused for ravi@example.com');
const prisma = new Proxy({}, {
  get: () => ({ findMany: async () => { throw failure; }, findFirst: async () => null })
});
function fakeModule(relPath, exports) {
  const file = require.resolve(path.join(__dirname, '..', relPath));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
fakeModule('src/lib/prisma.js', { prisma });
fakeModule('src/lib/r2.js', { deleteFromR2: async () => {} });

const { startCleanupScheduler } = require('../src/services/cleanup');

test('a failing background job logs the reason, with personal data removed', async () => {
  const lines = [];
  const logger = pino(new Writable({ write(chunk, _enc, done) { lines.push(chunk.toString()); done(); } }));
  const jobs = [];
  const realTimeout = global.setTimeout;
  const realInterval = global.setInterval;
  global.setTimeout = (fn) => { jobs.push(fn); return 0; };
  global.setInterval = (fn) => { jobs.push(fn); return 0; };
  try {
    startCleanupScheduler(logger);
  } finally {
    global.setTimeout = realTimeout;
    global.setInterval = realInterval;
  }
  jobs.forEach((run) => run());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const errors = lines.map((l) => JSON.parse(l)).filter((l) => l.level === 50);
  assert.ok(errors.length > 0, 'the failures were logged');
  for (const line of errors) {
    assert.match(JSON.stringify(line), /connection refused/, `reason missing from: ${JSON.stringify(line)}`);
    assert.doesNotMatch(JSON.stringify(line), /ravi@example\.com/, 'email must be removed');
  }
});

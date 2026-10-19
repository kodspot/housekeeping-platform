'use strict';

// Tests for src/lib/memory-watch.js using a fake cgroup directory.
// Run from apps/api: npm test

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const Fastify = require('fastify');
const { startMemoryWatch } = require('../src/lib/memory-watch');

const MiB = 1024 * 1024;

function fakeCgroup(limitBytes, currentBytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memwatch-'));
  fs.writeFileSync(path.join(dir, 'memory.max'), limitBytes === null ? 'max\n' : `${limitBytes}\n`);
  fs.writeFileSync(path.join(dir, 'memory.current'), `${currentBytes}\n`);
  return {
    dir,
    setCurrent: (bytes) => fs.writeFileSync(path.join(dir, 'memory.current'), `${bytes}\n`)
  };
}

function appWithCapturedLogs() {
  const lines = [];
  const stream = new Writable({ write(chunk, _enc, cb) { lines.push(chunk.toString()); cb(); } });
  const app = Fastify({ logger: { level: 'info', stream } });
  return { app, lines, logs: () => lines.map((l) => JSON.parse(l)) };
}

test('disabled when the container has no memory limit', async () => {
  const cg = fakeCgroup(null, 100 * MiB);
  const { app, logs } = appWithCapturedLogs();
  const watch = startMemoryWatch(app, { cgroupDir: cg.dir, intervalMs: 60000 });
  assert.equal(watch, null);
  assert.ok(logs().some((l) => /monitor disabled/.test(l.msg)));
  await app.close();
});

test('no warning below the threshold', async () => {
  const cg = fakeCgroup(400 * MiB, 200 * MiB);
  const { app, logs } = appWithCapturedLogs();
  const watch = startMemoryWatch(app, { cgroupDir: cg.dir, intervalMs: 60000 });
  const r = watch.check();
  assert.equal(r.warned, false);
  assert.ok(!logs().some((l) => /memory pressure/.test(l.msg)));
  watch.stop();
  await app.close();
});

test('warns with in-flight route templates (no query strings or ids), rate-limited, alert throttled', async () => {
  const cg = fakeCgroup(400 * MiB, 100 * MiB);
  const { app, logs } = appWithCapturedLogs();
  const alerts = [];
  const watch = startMemoryWatch(app, { cgroupDir: cg.dir, intervalMs: 60000, alert: (p) => alerts.push(p) });

  let release;
  const gate = new Promise((r) => { release = r; });
  app.get('/api/analytics/workers/:id', async () => { await gate; return { ok: true }; });
  await app.ready();

  const pending = app.inject({ method: 'GET', url: '/api/analytics/workers/abc123?token=FAKE_TOKEN_VALUE' });
  await new Promise((r) => setImmediate(r));

  cg.setCurrent(350 * MiB); // 87.5% of the limit
  const first = watch.check();
  assert.equal(first.warned, true);
  const warn = logs().find((l) => /memory pressure/.test(l.msg));
  assert.ok(warn, 'expected a memory-pressure warning');
  assert.equal(warn.memory.containerMiB, 350);
  assert.equal(warn.memory.limitMiB, 400);
  assert.equal(warn.memory.percent, 88);
  assert.equal(warn.inflightCount, 1);
  assert.match(warn.inflight[0], /^GET \/api\/analytics\/workers\/:id \(\d+ ms\)$/);

  // Only the monitor's own output (Fastify's built-in request logging is
  // covered by the error-handling redaction tests).
  const own = logs().filter((l) => /memory pressure/.test(l.msg)).map((l) => JSON.stringify(l)).join('\n') + JSON.stringify(alerts);
  assert.ok(!own.includes('FAKE_TOKEN_VALUE'), 'token must not be logged or alerted');
  assert.ok(!own.includes('abc123'), 'path ids must not be logged or alerted');

  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /88% of limit/);

  // Second check straight away: still above threshold but rate-limited.
  assert.equal(watch.check().warned, false);
  assert.equal(logs().filter((l) => /memory pressure/.test(l.msg)).length, 1);
  assert.equal(alerts.length, 1);

  release();
  const res = await pending;
  assert.equal(res.statusCode, 200);
  watch.stop();
  await app.close();
});

test('completed requests are no longer reported as in flight', async () => {
  const cg = fakeCgroup(400 * MiB, 380 * MiB);
  const { app, logs } = appWithCapturedLogs();
  const watch = startMemoryWatch(app, { cgroupDir: cg.dir, intervalMs: 60000, logEveryMs: 0 });
  app.get('/fast', async () => ({ ok: true }));
  await app.ready();
  await app.inject({ method: 'GET', url: '/fast' });
  watch.check();
  const warn = logs().find((l) => /memory pressure/.test(l.msg));
  assert.equal(warn.inflightCount, 0);
  watch.stop();
  await app.close();
});

test('an alert sink that throws does not break the monitor', async () => {
  const cg = fakeCgroup(400 * MiB, 390 * MiB);
  const { app } = appWithCapturedLogs();
  const watch = startMemoryWatch(app, { cgroupDir: cg.dir, intervalMs: 60000, alert: () => { throw new Error('boom'); } });
  assert.doesNotThrow(() => watch.check());
  watch.stop();
  await app.close();
});

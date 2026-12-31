'use strict';

// IMPROVEMENTS O7: the container started `sh -c "... && node index.js"`, so the shell was the
// main process (PID 1). Docker's stop signal went to the shell, which does not pass it on: the
// app never ran its graceful shutdown (index.js SIGTERM handler) and was killed after the grace
// period, cutting requests in flight. `exec` makes node the main process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('the container runs node as its main process, so a stop signal reaches the app', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  const cmd = dockerfile.split(/\r?\n/).filter((l) => /^CMD /.test(l));
  assert.equal(cmd.length, 1);
  assert.match(cmd[0], /exec node index\.js/);
});

test('the app shuts down gracefully on the stop signal', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(index, /\['SIGINT', 'SIGTERM'\]\.forEach/);
  assert.match(index, /await fastify\.close\(\)/);
});

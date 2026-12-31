'use strict';

// Calls to the photo bucket had no time-out, so a bucket that
// accepts the connection but never answers held each request (and its photo in memory) open
// for ever. The client now gives up (and retries, then fails) after a request time-out.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { once } = require('node:events');

test('a bucket that never answers makes the photo call fail instead of hanging', { timeout: 15000 }, async (t) => {
  const sockets = new Set();
  const server = http.createServer(() => { /* accept and never answer */ });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${server.address().port}`, S3_REGION: 'ap-south-1',
    R2_BUCKET_NAME: 'test-bucket', R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test',
    S3_REQUEST_TIMEOUT_MS: '300'
  });
  const r2 = require('../src/lib/r2');
  r2.setLogger({ warn() {}, error() {}, info() {} });
  t.after(() => { r2.r2Client.destroy(); for (const s of sockets) s.destroy(); server.close(); });

  const started = Date.now();
  await assert.rejects(r2.getFromR2('uploads/org-1/a.webp'), (err) => err.name === 'TimeoutError');
  assert.ok(Date.now() - started < 10000, 'gave up within seconds');
});

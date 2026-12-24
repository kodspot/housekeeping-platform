'use strict';

// Bug S14: uploads are read whole into memory (attachFieldsToBody) before any sign-in or route
// check, so a few large anonymous bodies at once could fill the app's 400 MB container and stop
// every hospital. Each upload's declared size is now checked and counted before its body is read.

const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const MB = 1024 * 1024;
const BOUNDARY = 'testboundary';
function multipart(bytes) {
  const head = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="image"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`;
  return Buffer.concat([Buffer.from(head), Buffer.alloc(bytes, 1), Buffer.from(`\r\n--${BOUNDARY}--\r\n`)]);
}
const upload = (app, bytes, remoteAddress = '203.0.113.7', headers = {}) => app.inject({
  method: 'POST', url: '/up', remoteAddress, payload: multipart(bytes),
  headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, ...headers }
});

test('the real app refuses an upload declared over 64 MB before reading it', async () => {
  const app = require('fastify')({ logger: false });
  await require('../src/plugins/content').registerContentPlugins(app);
  let reached = false;
  app.post('/up', async () => { reached = true; return { ok: true }; });
  await app.ready();
  const res = await upload(app, 10, undefined, { 'content-length': String(65 * MB) });
  assert.equal(res.statusCode, 413);
  assert.equal(reached, false);
  assert.equal((await upload(app, 1000)).statusCode, 200, 'a normal photo still goes through');
  await app.close();
});

test('uploads in flight are capped per address and in total; the room comes back when one ends', async () => {
  const { addUploadBudget } = require('../src/lib/upload-limits');
  const app = require('fastify')({ logger: false });
  addUploadBudget(app, { maxRequestBytes: 3000, totalBytes: 5000 });
  await app.register(require('@fastify/multipart'), { attachFieldsToBody: true });
  let open;
  const gate = new Promise((r) => { open = r; });
  app.post('/up', async (req) => { if (req.headers['x-hold']) await gate; return { ok: true }; });
  await app.ready();

  const held = upload(app, 2500, '203.0.113.7', { 'x-hold': '1' }); // stays in flight
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await upload(app, 1000, '203.0.113.7')).statusCode, 503, 'the same address is over its share');
  const busy = await upload(app, 2500, '198.51.100.9');
  assert.equal(busy.statusCode, 503, 'the total is full');
  assert.equal(busy.headers['retry-after'], '5');
  assert.equal((await upload(app, 1000, '198.51.100.9')).statusCode, 200, 'a small one from another address fits');
  assert.equal((await upload(app, 2500, '198.51.100.9', { 'content-length': '4000' })).statusCode, 413, 'over the request maximum');
  open();
  assert.equal((await held).statusCode, 200);
  assert.equal((await upload(app, 2500, '198.51.100.9')).statusCode, 200, 'released when the held upload ended');
  assert.equal((await app.inject({ method: 'POST', url: '/up', payload: { a: 1 } })).statusCode, 200, 'JSON bodies are not counted');
  await app.close();
});

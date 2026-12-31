'use strict';

// Where photos are stored is a setting (S3_ENDPOINT / S3_REGION). This proves upload,
// read and delete work against an S3-compatible store other than Cloudflare R2.
const test = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const sharp = require('sharp');
const { createFakeS3 } = require('../../../e2e/fake-s3');

test('a photo is stored, read back and deleted through the configured endpoint', async (t) => {
  const server = createFakeS3().listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env.S3_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
  process.env.S3_REGION = 'ap-south-1';
  process.env.R2_BUCKET_NAME = 'test-bucket';
  process.env.R2_ACCESS_KEY_ID = 'test';
  process.env.R2_SECRET_ACCESS_KEY = 'test';
  const r2 = require('../src/lib/r2');
  r2.setLogger({ warn() {}, error() {}, info() {} });
  t.after(() => { r2.r2Client.destroy(); server.closeAllConnections(); server.close(); });

  const photo = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#2a7' } }).jpeg().toBuffer();
  const url = await r2.uploadToR2(photo, 'image/jpeg', 'org-1');
  assert.match(url, /^\/images\/uploads\/org-1\/.+\.webp$/);

  const key = url.slice('/images/'.length);
  const stored = await r2.getFromR2(key);
  assert.strictEqual(stored.ContentType, 'image/webp');
  const meta = await sharp(Buffer.from(await stored.Body.transformToByteArray())).metadata();
  assert.strictEqual(meta.format, 'webp');
  assert.strictEqual(meta.width, 40);

  await r2.deleteFromR2(url);
  await assert.rejects(r2.getFromR2(key), (err) => err.name === 'NoSuchKey');
});

'use strict';

// Bug M2 (rest): photos are decoded in the app's own memory (a 400 MB container shared by every
// hospital). Before this fix sharp ran with its default limit (about 268 megapixels) and one
// libvips thread per CPU core: a 758 KB PNG of 16000x16000 cost about 240 MB to decode, and up
// to four uploads are decoded at once. Measured on a dev PC (scratch script, Dec 2026):
//   48 MP PNG 103 MB -> 46 MB with one thread; 256 MP PNG 243 MB -> 90 MB; JPEG 48 MP 10 MB.
// Now: one libvips thread per image, and a 50 MP limit for formats other than JPEG (JPEG shrinks
// while it loads, so large real phone photos keep being compressed).
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const sharp = require('sharp');

let r2, fakeS3, warnings;
test.before(async () => {
  fakeS3 = require('../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await once(fakeS3, 'listening');
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    R2_BUCKET_NAME: 'test-bucket', R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test'
  });
  r2 = require('../src/lib/r2');
  warnings = [];
  r2.setLogger({ warn: (o, m) => warnings.push([o, m]), error() {}, info() {} });
});
test.after(() => { r2.r2Client.destroy(); fakeS3.close(); });

const blank = (w, h, fmt) => {
  const img = sharp({ create: { width: w, height: h, channels: 3, background: '#888' } });
  return (fmt === 'png' ? img.png({ compressionLevel: 9 }) : img.jpeg({ quality: 80 })).toBuffer();
};

test('one libvips thread per image (half the decode memory)', () => {
  assert.equal(sharp.concurrency(), 1);
});

test('a PNG over 50 megapixels is not decoded (stored as sent, with a warning)', { timeout: 60000 }, async () => {
  const url = await r2.uploadToR2(await blank(8000, 7000, 'png'), 'image/png', 'org-m2');
  assert.match(url, /\.png$/, 'not turned into WebP: the decode was refused');
  assert.ok(warnings.some(([o]) => /pixel limit/i.test(String(o && o.reason))), 'the refusal is logged');
});

test('a large JPEG phone photo is still compressed to WebP, as before', { timeout: 60000 }, async () => {
  const url = await r2.uploadToR2(await blank(8000, 7000, 'jpeg'), 'image/jpeg', 'org-m2');
  assert.match(url, /\.webp$/);
});

test('an ordinary 800 px photo is compressed to WebP, as before', async () => {
  const url = await r2.uploadToR2(await blank(800, 600, 'jpeg'), 'image/jpeg', 'org-m2');
  assert.match(url, /\.webp$/);
});

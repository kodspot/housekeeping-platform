'use strict';

// While photos move to another store, one that is not in the main store yet is shown from the second,
// read-only store (src/lib/r2.js). A photo removed on purpose must not come back, and a store that
// refuses or fails must never look like "no photo".
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createFakeS3 } = require('../../../e2e/fake-s3');

const main = createFakeS3({ versioned: true }); // as Amazon S3 with versions
const second = createFakeS3();
const logged = [];
let r2;

test.before(async () => {
  for (const s of [main, second]) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); }
  const at = (s) => `http://127.0.0.1:${s.address().port}`;
  Object.assign(process.env, {
    S3_ENDPOINT: at(main), S3_REGION: 'ap-south-1', R2_BUCKET_NAME: 'main', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's',
    PHOTOS2_ENDPOINT: at(second), PHOTOS2_REGION: 'auto', PHOTOS2_BUCKET: 'second', PHOTOS2_KEY_ID: 'k', PHOTOS2_SECRET: 's'
  });
  r2 = require('../src/lib/r2');
  r2.setLogger({ info() {}, warn() {}, error(...a) { logged.push(a); } });
});
test.after(() => {
  r2.r2Client.destroy(); r2.secondClient?.destroy();
  for (const s of [main, second]) { s.closeAllConnections(); s.close(); }
});
test.beforeEach(() => {
  for (const s of [main, second]) { s.objects.clear(); s.requests.length = 0; s.fail = 0; }
  logged.length = 0;
});

const put = (s, bucket, key, text) => s.objects.set(`/${bucket}/${key}`, { body: Buffer.from(text), type: 'image/webp', etag: 'x', time: new Date() });
const read = async (key) => Buffer.from(await (await r2.getFromR2(key)).Body.transformToByteArray()).toString();
const missing = (err) => err.name === 'NoSuchKey' && err.$metadata.httpStatusCode === 404;

test('a photo only in the second store is shown; one in both comes from the main store', async () => {
  put(second, 'second', 'uploads/o/1.webp', 'old');
  put(second, 'second', 'uploads/o/2.webp', 'old');
  put(main, 'main', 'uploads/o/2.webp', 'new');
  assert.equal(await read('uploads/o/1.webp'), 'old');
  assert.equal(await read('uploads/o/2.webp'), 'new');
  assert.equal(second.requests.length, 1, 'the second store is asked only when the main one has no such photo');
});

test('missing in both stores: the same error as today (404), nothing logged', async () => {
  await assert.rejects(r2.getFromR2('uploads/o/none.webp'), missing);
  assert.equal(logged.length, 0);
});

test('a photo deleted in the main store does not come back from the second', async () => {
  put(main, 'main', 'uploads/o/1.webp', 'x');
  put(second, 'second', 'uploads/o/1.webp', 'x');
  await r2.deleteFromR2('/images/uploads/o/1.webp');
  await assert.rejects(r2.getFromR2('uploads/o/1.webp'), missing);
});

test('the main store refuses or fails: no fallback, the error is logged and passed on', async () => {
  put(second, 'second', 'uploads/o/1.webp', 'old');
  for (const status of [403, 500]) {
    main.fail = status;
    await assert.rejects(r2.getFromR2('uploads/o/1.webp'), (err) => err.$metadata.httpStatusCode === status);
  }
  assert.equal(second.requests.length, 0);
  assert.equal(logged.length, 2);
});

test('the second store fails: an error, not "no photo"', async () => {
  second.fail = 403;
  await assert.rejects(r2.getFromR2('uploads/o/9.webp'), (err) => err.$metadata.httpStatusCode === 403);
  assert.equal(logged.length, 1);
});

test('reset data: photos in either store are hidden, the second store is never written, other hospitals stay', async () => {
  for (const n of [1, 2, 3]) put(main, 'main', `uploads/o/${n}.webp`, 'x');
  for (const n of [3, 4, 5, 6]) put(second, 'second', `uploads/o/${n}.webp`, 'x');
  put(second, 'second', 'uploads/other/1.webp', 'theirs');
  assert.equal(await r2.bulkDeleteByPrefix('o'), 3);
  for (const n of [1, 2, 3, 4, 5, 6]) await assert.rejects(r2.getFromR2(`uploads/o/${n}.webp`), missing);
  assert.equal(await read('uploads/other/1.webp'), 'theirs');
  assert.ok(second.requests.every((q) => q.startsWith('GET ')), 'only reads in the second store');
  assert.equal(second.objects.size, 5);
});

test('an empty setting means no second store', () => {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, ['-e', "console.log(require('./src/lib/r2').secondClient)"],
    { cwd: require('node:path').join(__dirname, '..'), env: { ...process.env, PHOTOS2_SECRET: '' }, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'null', r.stderr);
});

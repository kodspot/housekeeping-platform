'use strict';

// Bug R22: the full report's logo loader (reports.js loadOrgLogoBuffer) swallowed a failed
// logo fetch with catch(_) { return null }, so a broken logo was invisible in the log. And
// the PNG conversion was returned without await, so a logo that could not be converted
// escaped that catch and failed the whole report (500). Both now log a redacted warning
// and the report is made without the logo, as the loader intended.
// The storage client is stubbed: nothing leaves the machine.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Writable } = require('node:stream');
const pino = require('pino');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

let storage;
function fakeModule(relPath, exports) {
  const file = require.resolve(path.join(__dirname, '..', relPath));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
fakeModule('src/lib/prisma.js', { prisma: {}, connectWithRetry: async () => {} });
fakeModule('src/lib/r2.js', { getFromR2: (key) => storage(key) });

const { loadOrgLogoBuffer } = require('../src/routes/reports');

function captureLog() {
  const lines = [];
  const log = pino(new Writable({ write(c, _e, done) { lines.push(JSON.parse(c.toString())); done(); } }));
  return { log, warnings: () => lines.filter((l) => l.level === 40) };
}
const LOGO = '/images/uploads/org-r22/logo.webp';

test('a failed logo fetch is logged (redacted) and the report gets no logo', async () => {
  storage = async () => { throw new Error('storage refused for ravi.kumar@example.com +91 98765 43210'); };
  const { log, warnings } = captureLog();
  assert.equal(await loadOrgLogoBuffer(LOGO, log), null);
  assert.equal(warnings().length, 1, 'the failure was logged as a warning');
  assert.match(warnings()[0].reason, /storage refused/);
  assert.doesNotMatch(JSON.stringify(warnings()[0]), /ravi\.kumar@example\.com|98765/, 'personal data removed');
});

test('a logo that cannot be converted is logged and the report gets no logo (no failure)', async () => {
  storage = async () => ({ Body: Buffer.from('not an image') });
  const { log, warnings } = captureLog();
  assert.equal(await loadOrgLogoBuffer(LOGO, log), null);
  assert.equal(warnings().length, 1, 'the failure was logged as a warning');
});

test('a good logo is still converted to PNG, nothing logged', async () => {
  const webp = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).webp().toBuffer();
  storage = async () => ({ Body: webp });
  const { log, warnings } = captureLog();
  const png = await loadOrgLogoBuffer(LOGO, log);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(warnings().length, 0);
});

test('no logo set: nothing fetched, nothing logged', async () => {
  storage = async () => { throw new Error('must not be called'); };
  const { log, warnings } = captureLog();
  assert.equal(await loadOrgLogoBuffer(null, log), null);
  assert.equal(warnings().length, 0);
});

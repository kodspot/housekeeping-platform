'use strict';

// Tests for the error-log file writer in src/errors.js: rotation, behaviour
// when the log directory is not writable, and the startup check.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'error-log-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
  ERROR_LOG_DIR: DIR,
  ERROR_LOG_MAX_BYTES: '2000'
});
global.fetch = async () => ({ ok: true, status: 200 });

const { logError, checkErrorLog } = require('../src/errors');

test('rotates to error.log.1 instead of discarding history', async () => {
  for (let i = 0; i < 30; i++) await logError(new Error(`entry ${i} ${'x'.repeat(80)}`));
  const current = path.join(DIR, 'error.log');
  const previous = path.join(DIR, 'error.log.1');
  assert.ok(fs.existsSync(previous), 'previous file kept');
  // When the last entry is the one that fills the file, the file has just been moved to
  // error.log.1 and the new error.log does not exist until the next entry (entry lengths
  // depend on the Node version and the time zone; seen on Node 22).
  const currentText = fs.existsSync(current) ? fs.readFileSync(current, 'utf8') : '';
  assert.ok(Buffer.byteLength(currentText) <= 2000 + 4096, 'current file stays near the limit');
  assert.match(fs.readFileSync(previous, 'utf8') + currentText, /entry 29/);
});

test('entries are written with credentials removed', async () => {
  await logError(new Error('failed GET /api/images/a.webp?token=eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiRkFLRSJ9.ZmFrZV9zaWduYXR1cmU'));
  const text = fs.readFileSync(path.join(DIR, 'error.log'), 'utf8');
  assert.ok(text.includes('token=[REDACTED]'));
  assert.ok(!text.includes('eyJ1c2VyIjoiRkFLRSJ9'));
});

test('an unwritable log location is reported once, then rate-limited, and never throws', async () => {
  const blocker = path.join(DIR, 'not-a-dir');
  fs.writeFileSync(blocker, 'a file where the log directory should be');
  process.env.ERROR_LOG_DIR = path.join(blocker, 'logs');
  const original = console.error;
  const reports = [];
  console.error = (...a) => reports.push(a.join(' '));
  try {
    await logError(new Error('first'));
    await logError(new Error('second'));
    await logError(new Error('third'));
  } finally {
    console.error = original;
    process.env.ERROR_LOG_DIR = DIR;
  }
  assert.equal(reports.length, 1, 'one report, the rest suppressed');
  assert.match(reports[0], /Failed to write to error log .*error\.log: E[A-Z]+\. Errors are still written to stdout\./);
});

test('startup check reports writable and unwritable locations', async () => {
  const messages = [];
  const logger = { info: (m) => messages.push(['info', m]), warn: (m) => messages.push(['warn', m]) };
  assert.equal(await checkErrorLog(logger), true);
  assert.equal(messages.at(-1)[0], 'info');

  process.env.ERROR_LOG_DIR = path.join(DIR, 'not-a-dir', 'logs');
  try {
    assert.equal(await checkErrorLog(logger), false);
  } finally {
    process.env.ERROR_LOG_DIR = DIR;
  }
  assert.equal(messages.at(-1)[0], 'warn');
  assert.match(messages.at(-1)[1], /is not writable/);
});

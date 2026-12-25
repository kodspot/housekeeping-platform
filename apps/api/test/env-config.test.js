'use strict';

// Master audit M41: setting up a new server (a cloud move) from the repo had traps. R2_ACCOUNT_ID
// was required even when photos live on another S3 store (S3_ENDPOINT), and a production server
// without APP_URL started silently and printed QR codes pointing at http://localhost:3000.
// src/config/env.js is run in a child process; every variable is given explicitly ('' = missing),
// so the developer's own .env file cannot fill anything in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ENV_JS = path.join(__dirname, '..', 'src', 'config', 'env.js');
const BASE = {
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db', JWT_SECRET: 'x', COOKIE_SECRET: 'x', ADMIN_KEY: 'x',
  R2_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET_NAME: 'b',
  S3_ENDPOINT: '', S3_REGION: '', APP_URL: 'https://app.example.org', NODE_ENV: 'development', DATA_ENCRYPTION_KEY: ''
};
function load(overrides) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...BASE, ...overrides };
  return spawnSync(process.execPath, ['-e', `require(${JSON.stringify(ENV_JS)})`], { env, encoding: 'utf8' });
}

test('photos on another S3 store do not need the Cloudflare account id', () => {
  const r = load({ R2_ACCOUNT_ID: '', S3_ENDPOINT: 'https://s3.ap-south-1.amazonaws.com', S3_REGION: 'ap-south-1' });
  assert.equal(r.status, 0, r.stderr);
});

test('on Cloudflare R2 (no S3_ENDPOINT) the account id is still required', () => {
  const r = load({ R2_ACCOUNT_ID: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /R2_ACCOUNT_ID/);
});

test('a production server without APP_URL says so loudly (QR codes would point at localhost)', () => {
  const r = load({ NODE_ENV: 'production', APP_URL: '', DATA_ENCRYPTION_KEY: 'a'.repeat(64) });
  assert.equal(r.status, 0, 'it still starts');
  assert.match(r.stderr, /APP_URL/);
});

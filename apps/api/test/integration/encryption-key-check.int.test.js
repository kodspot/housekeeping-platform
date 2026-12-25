'use strict';

// IMPROVEMENTS / master audit M39: with a wrong DATA_ENCRYPTION_KEY (a server move, a mistyped
// setting) nothing noticed: Aadhaar numbers showed as scrambled text, and saving a record
// encrypted that text again. The app now decrypts one stored value at start and reports a
// mismatch (log + alert) without refusing to start.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const KEY_A = crypto.randomBytes(32).toString('hex');
const KEY_B = crypto.randomBytes(32).toString('hex');
const realKey = process.env.DATA_ENCRYPTION_KEY;

let prisma, orgId, emptyOrgId;

before(async () => {
  if (skip) return;
  Object.assign(process.env, { DATABASE_URL: DB_URL, DATA_ENCRYPTION_KEY: KEY_A });
  ({ prisma } = require('../../src/lib/prisma'));
  const { encryptField } = require('../../src/lib/crypto');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  orgId = (await prisma.organization.create({ data: { name: 'Key Hospital', slug: `key-${tag}` } })).id;
  emptyOrgId = (await prisma.organization.create({ data: { name: 'No Aadhaar Hospital', slug: `key-empty-${tag}` } })).id;
  await prisma.worker.create({ data: { orgId, name: 'Asha', aadharNo: encryptField('4321 8765 2109') } });
});

after(async () => {
  if (realKey === undefined) delete process.env.DATA_ENCRYPTION_KEY; else process.env.DATA_ENCRYPTION_KEY = realKey;
  if (prisma) await prisma.$disconnect();
});

test('the key that encrypted the stored values: ok', { skip }, async () => {
  const { checkEncryptionKey } = require('../../src/services/encryption-key-check');
  process.env.DATA_ENCRYPTION_KEY = KEY_A;
  assert.equal(await checkEncryptionKey(prisma, { orgId }), 'ok');
});

test('another key: mismatch', { skip }, async () => {
  const { checkEncryptionKey } = require('../../src/services/encryption-key-check');
  process.env.DATA_ENCRYPTION_KEY = KEY_B;
  assert.equal(await checkEncryptionKey(prisma, { orgId }), 'mismatch');
});

test('nothing encrypted yet, or no key: nothing to check', { skip }, async () => {
  const { checkEncryptionKey } = require('../../src/services/encryption-key-check');
  process.env.DATA_ENCRYPTION_KEY = KEY_A;
  assert.equal(await checkEncryptionKey(prisma, { orgId: emptyOrgId }), 'nothing-to-check');
  delete process.env.DATA_ENCRYPTION_KEY;
  assert.equal(await checkEncryptionKey(prisma, { orgId }), 'no-key');
});

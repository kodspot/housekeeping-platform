'use strict';

// Bug K4: lib/audit.js logged the raw err.message when an audit write failed; a database error
// can echo the row's values (names, e-mails, phones). It now logs the app's redacted form,
// { reason, stack }, as index.js does. Prisma is stubbed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

let failWrite;
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: { auditLog: { create: () => new Promise((_, reject) => { failWrite = reject; }) } } };
require.cache[prismaPath] = stub;

const { audit } = require('../src/lib/audit');

test('a failed audit write is logged without the personal data in the error', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => { logged.push(args); });

  audit({ orgId: 'org-k4', action: 'worker_created', newValue: { name: 'Ravi Kumar' } });
  failWrite(new Error('insert failed for ravi.kumar@example.com +91 98765 43210'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(logged.length, 1, 'the failure is logged once');
  assert.doesNotMatch(JSON.stringify(logged[0]), /ravi\.kumar@example\.com|98765/, 'personal data removed');
  const [label, detail] = logged[0];
  assert.equal(label, '[audit] write failed:');
  assert.match(detail.reason, /insert failed/);
  assert.equal(typeof detail.stack, 'string');
});

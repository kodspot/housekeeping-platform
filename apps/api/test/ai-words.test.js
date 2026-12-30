'use strict';

// W13 (owner 2026-12-30): the AI assistant is told what the product's words mean, so it does
// not read a cleaning round as a staff shift, or a floor check-in as attendance, and does not
// call a paid off an absence. No AI call is made: this checks the instructions it is given.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath; stub.loaded = true; stub.exports = { prisma: {}, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const { buildSystemPrompt } = require('../src/routes/ai').dataForTests;

test('the assistant\'s instructions explain the words that are easy to mix up', () => {
  const text = buildSystemPrompt('DATA');
  for (const word of ['Cleaning round', 'Work shift', 'Attendance mark', 'Weekly off', 'Floor check-in', 'Overtime']) {
    assert.ok(text.includes('- ' + word + ':'), word + ' is explained');
  }
  assert.match(text, /"shift" beside cleaning records[^.]*means a cleaning round/);
  assert.match(text, /A day counted as an off is not an absence/);
  assert.ok(text.endsWith('CURRENT OPERATIONAL DATA:\nDATA'), 'the hospital\'s data still comes last');
  assert.ok(!/shift coverage/.test(text), 'the abilities no longer say "shift coverage"');
});

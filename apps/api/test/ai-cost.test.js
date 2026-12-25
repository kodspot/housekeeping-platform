'use strict';

// Bug G4: the AI cost on the super admin dashboard was 1000x too high. The prices are per
// million tokens ($0.15 in, $0.60 out) but were applied per token as 0.00015 and 0.0006,
// i.e. per thousand. The dashboards add up the cost saved with each AI answer, so a
// million tokens showed as $150 instead of $0.15. Prisma stubbed: the saved row is captured.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const saved = [];
const fakePrisma = { aiUsageLog: { create: async ({ data }) => { saved.push(data); return data; } } };
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const { logAiUsage } = require('../src/routes/ai').dataForTests;

function savedCost(data) {
  logAiUsage('org-1', 'user-1', data);
  return saved.at(-1).estimatedCostUsd;
}

test('a million input tokens cost $0.15 and a million output tokens $0.60', () => {
  const input = savedCost({ source: 'llm', promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 });
  const output = savedCost({ source: 'llm', promptTokens: 0, completionTokens: 1_000_000, totalTokens: 1_000_000 });
  assert.ok(Math.abs(input - 0.15) < 1e-9, `saved cost for a million input tokens: $${input}`);
  assert.ok(Math.abs(output - 0.60) < 1e-9, `saved cost for a million output tokens: $${output}`);
});

test('a usual answer (1,500 tokens in, 400 out) costs about $0.0005, not $0.47', () => {
  const cost = savedCost({ source: 'llm', promptTokens: 1500, completionTokens: 400, totalTokens: 1900 });
  assert.ok(Math.abs(cost - 0.000465) < 1e-12, `saved cost ${cost}`);
});

test('answers from the data (no AI call) still cost nothing', () => {
  assert.equal(savedCost({ source: 'sql', handler: 'dashboard', promptTokens: 0, completionTokens: 0 }), 0);
});

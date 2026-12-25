'use strict';

// Bug I7: with a Gemini "Pro" model set (Gemini API or Vertex AI), every AI-written answer
// failed. The request always asked to switch thinking off (thinkingBudget: 0, added in
// 4e9f0d5 "for faster responses"), but Pro models cannot switch it off: Google documents
// 2.5 Pro's budget as 128-32768 ("Cannot disable thinking") and answers 0 with 400
// INVALID_ARGUMENT (https://ai.google.dev/gemini-api/docs/thinking). The least thinking a
// Pro model allows is 128, which keeps the original intent.
// No call reaches Google: fetch is stubbed and answers as the documented rule says.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
  VERTEX_AI_PROJECT: 'unit-project'
});

const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: {}, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const { callGemini, callVertexAI } = require('../src/routes/ai').dataForTests;

const sent = [];
const realFetch = global.fetch;
const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
before(() => {
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('169.254.169.254')) return json(200, { access_token: 'unit-token', expires_in: 3600 }); // metadata token for Vertex
    const body = JSON.parse(opts.body);
    sent.push({ url: String(url), body });
    const model = String(url).match(/models\/([^:]+):/)[1];
    const budget = body.generationConfig.thinkingConfig?.thinkingBudget;
    if (/pro/.test(model) && budget !== undefined && (budget < 128 || budget > 32768)) {
      return json(400, { error: { code: 400, message: 'Budget 0 is invalid. This model only works in thinking mode.', status: 'INVALID_ARGUMENT' } });
    }
    return json(200, { candidates: [{ content: { parts: [{ text: 'Answer from ' + model }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
  };
});
after(() => { global.fetch = realFetch; });

test('a Gemini Pro model gets an answer (Gemini API and Vertex AI)', async () => {
  assert.equal((await callGemini('unit-key', 'gemini-2.5-pro', 'system', 'question', 1024)).text, 'Answer from gemini-2.5-pro');
  assert.equal((await callVertexAI(null, 'gemini-2.5-pro', 'system', 'question', 1024)).text, 'Answer from gemini-2.5-pro');
  assert.deepEqual(sent.at(-1).body.generationConfig.thinkingConfig, { thinkingBudget: 128 }, 'the least thinking a Pro model allows');
});

test('Flash models keep thinking switched off, as before', async () => {
  for (const call of [callGemini, callVertexAI]) {
    await call('unit-key', 'gemini-2.5-flash', 'system', 'question', 1024);
    assert.deepEqual(sent.at(-1).body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  }
  await callGemini('unit-key', 'gemini-2.0-flash', 'system', 'question', 1024);
  assert.equal(sent.at(-1).body.generationConfig.thinkingConfig, undefined, 'older models get no thinking setting, as before');
  assert.equal(sent.at(-1).body.generationConfig.temperature, 0.3);
});

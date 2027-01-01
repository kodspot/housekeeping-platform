'use strict';

// An AI service that speaks OpenAI's chat format at its own full address (Amazon Bedrock in Mumbai):
// the address is used as it is. Azure OpenAI and OpenAI keep their requests exactly as before.
// No call leaves this computer: fetch is stubbed.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
Object.assign(stub, { filename: prismaPath, loaded: true, exports: { prisma: {}, connectWithRetry: async () => {} } });
require.cache[prismaPath] = stub;
const { callAzureOpenAI } = require('../src/routes/ai').dataForTests;

const realFetch = global.fetch;
let sent, content;
before(() => {
  global.fetch = async (url, opts) => {
    sent = { url: String(url), headers: opts.headers, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }) };
  };
});
beforeEach(() => { content = 'Answer'; });
after(() => { global.fetch = realFetch; });

test('a full chat address is used as it is, with the model and the key as a bearer', async () => {
  const address = 'https://ai.example/openai/v1/chat/completions';
  for (const typed of [address, address + '/']) {
    const res = await callAzureOpenAI(typed + '|unit-key', 'openai.gpt-oss-120b-1:0', 'system', 'question', 1024);
    assert.equal(res.text, 'Answer');
    assert.equal(res.usage.totalTokens, 5);
    assert.equal(sent.url, address);
    assert.equal(sent.headers.Authorization, 'Bearer unit-key');
    assert.equal(sent.body.model, 'openai.gpt-oss-120b-1:0');
    assert.equal(sent.body.reasoning_effort, 'low', 'thinking must not use up the answer');
  }
});

test('thinking written into the answer is never shown', async () => {
  content = '<reasoning>The admin wants\na list.</reasoning>\nClean room 1 first.';
  assert.equal((await callAzureOpenAI('https://ai.example/v1/chat/completions|k', 'openai.gpt-oss-120b', 's', 'q')).text, 'Clean room 1 first.');
  content = '<reasoning>only thinking</reasoning>';
  assert.equal((await callAzureOpenAI('https://ai.example/v1/chat/completions|k', 'openai.gpt-oss-120b', 's', 'q')).text, 'No response generated.');
});

test('Azure OpenAI and OpenAI: exactly as before', async () => {
  await callAzureOpenAI('https://res.openai.azure.com/|azure-key', 'gpt-4o', 'system', 'question', 500);
  assert.equal(sent.url, 'https://res.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2025-01-01-preview');
  assert.equal(sent.headers['api-key'], 'azure-key');
  const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'question' }];
  assert.deepEqual(sent.body, { messages, max_tokens: 500, temperature: 0.3 });
  await callAzureOpenAI('openai-key', 'gpt-4o', 'system', 'question', 500);
  assert.equal(sent.url, 'https://api.openai.com/v1/chat/completions');
  assert.deepEqual(sent.body, { model: 'gpt-4o', messages, max_tokens: 500, temperature: 0.3 });
});

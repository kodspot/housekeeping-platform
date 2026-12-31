'use strict';

// Bug I11: the AI routes logged raw error messages. A failing database query or an AI
// provider answer can echo names, phones or e-mails, and those reached the server log.
// The log must keep the reason in the app's redacted form (safeErrorMessage /
// safeStackFrames, as index.js does) and keep its other fields (orgId, handler, provider).
// Prisma and fetch are stubbed: no database, no call leaves the machine.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { Writable } = require('node:stream');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
  VERTEX_AI_PROJECT: 'unit-project', VERTEX_AI_ENABLED: 'true'
});
delete process.env.SLACK_WEBHOOK_URL;

const PERSONAL = 'Ravi Kumar ravi.kumar@example.com +91 98765 43210';
const personalError = () => new Error('stub failure for ' + PERSONAL);
const ORG = 'org-i11';
let contextFails = true;

const failing = () => new Proxy(() => {}, { get: () => failing(), apply: () => Promise.reject(personalError()) });
const tables = {
  user: { findUnique: async ({ where }) => ({ id: where.id, orgId: ORG, role: 'ADMIN', isActive: true, name: 'Admin', email: 'a@x.in', tokenInvalidBefore: null }) },
  loginSession: { updateMany: async () => ({ count: 0 }) },
  aiUsageLog: { create: async () => ({}) },
  organization: {
    findUnique: ({ select }) => {
      if (select.status) return Promise.resolve({ status: 'ACTIVE', dataResetInProgress: false });
      if (select.aiEnabled) return Promise.resolve({ aiEnabled: true, aiProvider: 'vertex-ai', aiModel: 'gemini-2.5-flash', aiApiKey: null, aiDailyUserQueryLimit: 100, aiMonthlyTokenLimit: 500000 });
      if (select.aiTokensUsedThisMonth) return Promise.resolve({ aiMonthlyTokenLimit: 500000, aiTokensUsedThisMonth: 0, aiTokensResetAt: new Date() });
      if (select.name && contextFails) throw personalError(); // the AI context cannot be built
      return Promise.reject(personalError());
    },
    update: async () => ({})
  }
};
// Every other query fails with the personal-data message.
const fakePrisma = new Proxy({}, { get: (_, model) => String(model).startsWith('$') ? failing() : new Proxy({}, { get: (__, fn) => (tables[model] && tables[model][fn]) || failing() }) });
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const Fastify = require('fastify');
const jwt = require('jsonwebtoken');
const aiRoutes = require('../src/routes/ai');

const lines = [];
let app;
const realFetch = global.fetch;
before(async () => {
  global.fetch = async (url) => {
    if (String(url).includes('169.254.169.254') || String(url).includes('metadata.google')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'unit-token', expires_in: 3600 }), text: async () => 'unit-project' };
    }
    return { ok: false, status: 500, json: async () => ({}), text: async () => 'upstream echoed ' + PERSONAL };
  };
  const stream = new Writable({ write(chunk, _enc, done) { lines.push(chunk.toString()); done(); } });
  app = Fastify({ logger: { level: 'info', stream } });
  await app.register(aiRoutes);
  await app.ready();
});
after(async () => { await app.close(); global.fetch = realFetch; });

let n = 0;
async function ask(url, body) {
  const token = jwt.sign({ userId: 'user-i11-' + (++n) }, process.env.JWT_SECRET);
  return app.inject({ method: 'POST', url, headers: { authorization: 'Bearer ' + token }, payload: body });
}
const logged = (msg) => lines.map((l) => JSON.parse(l)).filter((l) => l.msg === msg);

function assertRedacted(msg, fields) {
  const found = logged(msg);
  assert.ok(found.length > 0, `"${msg}" was logged`);
  for (const line of found) {
    const text = JSON.stringify(line);
    assert.doesNotMatch(text, /ravi\.kumar@example\.com/, `e-mail reached the log: ${text}`);
    assert.doesNotMatch(text, /98765/, `phone reached the log: ${text}`);
    assert.match(String(line.reason), /stub failure|upstream echoed/, `the reason is kept: ${text}`);
    for (const [k, v] of Object.entries(fields)) assert.equal(line[k], v, `${k} kept in "${msg}"`);
  }
}

test('chat: failing SQL handler and failing context build are logged without personal data', async () => {
  const res = await ask('/ai/chat', { message: 'top workers' });
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().code, 'AI_CONTEXT_ERROR', 'the answer is unchanged');
  assertRedacted('SQL handler failed, falling through to LLM', { handler: 'workers' });
  assertRedacted('AI context build failed', { orgId: ORG });
});

test('analyze: failing SQL analysis and failing context build are logged without personal data', async () => {
  const res = await ask('/ai/analyze', { type: 'best-performers' });
  assert.equal(res.json().code, 'AI_CONTEXT_ERROR');
  assertRedacted('SQL analyze failed, falling through to LLM', { type: 'best-performers' });
  assertRedacted('AI analyze context error', { orgId: ORG });
});

test('chat and analyze: a failing AI provider is logged without personal data', async () => {
  contextFails = false;
  const chat = await ask('/ai/chat', { message: 'which rooms need attention this week please' });
  assert.equal(chat.statusCode, 502, chat.body);
  assertRedacted('AI chat error', { orgId: ORG, provider: 'vertex-ai' });
  const analyze = await ask('/ai/analyze', { type: 'recommendations' });
  assert.equal(analyze.statusCode, 502, analyze.body);
  assertRedacted('AI analyze error', { orgId: ORG, provider: 'vertex-ai' });
});

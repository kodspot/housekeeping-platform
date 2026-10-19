'use strict';

// Security regression tests for the global error handler (src/errors.js):
// fake credentials must never reach audit rows, alert payloads, the error
// log or stdout, and client disconnects must not be reported as server errors.
// All tokens and credentials here are fake; network calls are stubbed.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Writable } = require('node:stream');

const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiRkFLRSJ9.ZmFrZV9zaWduYXR1cmVfdmFsdWU';
const SENTINEL = 'SENTINEL_FAKE_PASSWORD_123';
const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'errors-redaction-'));
const LOG_FILE = path.join(LOG_DIR, 'error.log');

// Env must be set before src/errors.js (and src/config/env.js) load. Alert
// channels point at fake hosts and fetch is stubbed, so nothing is sent.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
  ERROR_LOG_DIR: LOG_DIR, ERROR_LOG_MAX_BYTES: String(50 * 1024 * 1024),
  SLACK_WEBHOOK_URL: 'https://hooks.example.invalid/slack',
  ALERT_TELEGRAM_BOT_TOKEN: 'telegram-unit-test', ALERT_TELEGRAM_CHAT_ID: '1',
  ALERT_WEBHOOK_URL: 'https://hooks.example.invalid/webhook'
});

const sent = [];
global.fetch = async (url, opts = {}) => { sent.push(`${url} ${opts.body || ''}`); return { ok: true, status: 200 }; };

const audits = [];
const auditPath = require.resolve('../src/lib/audit');
const auditStub = new Module(auditPath, module);
auditStub.filename = auditPath;
auditStub.loaded = true;
auditStub.exports = { audit: (o) => audits.push(o), auditCtx: () => ({ orgId: null, actorType: 'unknown' }) };
require.cache[auditPath] = auditStub;

const Fastify = require('fastify');
const { z } = require('zod');
const { registerErrorHandlers } = require('../src/errors');
const { requestLogSerializer } = require('../src/lib/redact');

const logLines = [];
let app;

const fileText = () => (fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '');
const tick = () => new Promise((r) => setTimeout(r, 20));
const everything = () => [JSON.stringify(audits), sent.join('\n'), fileText(), logLines.join('')].join('\n');

before(async () => {
  const stream = new Writable({ write(chunk, _e, cb) { logLines.push(chunk.toString()); cb(); } });
  app = Fastify({ logger: { level: 'info', stream, serializers: { req: requestLogSerializer } } });
  registerErrorHandlers(app);
  app.get('/api/images/*', async () => { throw new Error('object storage exploded'); });
  app.post('/api/auth/login', async (req) => ({ ok: true, got: req.body }));
  app.get('/api/zod', async () => { z.object({ shift: z.enum(['MORNING', 'NIGHT']) }).parse({ shift: SENTINEL }); });
  app.get('/api/prisma-timeout', async () => {
    const e = new Error('\nInvalid `prisma.user.findUnique()` invocation:\n{ where: { email: "person@example.com" } }\n\nTimed out fetching a new connection from the connection pool. (Current connection pool timeout: 10, connection limit: 3)');
    e.name = 'PrismaClientKnownRequestError';
    e.code = 'P2024';
    throw e;
  });
  app.get('/api/client-abort', async (req) => {
    Object.defineProperty(req.raw, 'aborted', { value: true, configurable: true });
    throw Object.assign(new Error('premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  });
  app.get('/api/upstream-reset', async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); });
  app.get('/api/limited', { onRequest: async () => { throw { statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded, retry in 1 minute', retryAfter: '1 minute' }; } }, async () => 'unreachable');
  await app.ready();
});

after(async () => { await app.close(); });

test('server error on an image URL: no token in audit, alerts, error log or stdout', async () => {
  const res = await app.inject({ method: 'GET', url: `/api/images/org1/cleaning/f.webp?token=${FAKE_JWT}` });
  assert.equal(res.statusCode, 500);
  await tick();
  const a = audits.at(-1);
  assert.equal(a.action, 'api_error');
  assert.equal(a.newValue.url, '/api/images/*');
  assert.equal(a.newValue.statusCode, 500, 'records the status actually returned');
  assert.equal(a.newValue.error, 'object storage exploded');
  assert.equal(sent.length, 3, 'Slack, Telegram and webhook alerts are still sent');
  for (const s of sent) assert.ok(s.includes('/api/images/*'));
  assert.match(fileText(), /object storage exploded \[GET \/api\/images\/\*\]/);
  const all = everything();
  assert.ok(!all.includes(FAKE_JWT), 'fake JWT leaked');
  assert.ok(!all.includes('token='), 'token parameter leaked');
});

test('malformed JSON body: no body fragment stored anywhere, no error-log entry for a 400', async () => {
  const before = fileText();
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/json' }, payload: `{"email":"a@b.co","password": ${SENTINEL}}` });
  assert.equal(res.statusCode, 400);
  await tick();
  assert.equal(audits.at(-1).newValue.error, 'Invalid request body');
  assert.equal(audits.at(-1).newValue.url, '/api/auth/login');
  assert.equal(fileText(), before, '4xx is not written to the error log');
  assert.ok(!everything().includes(SENTINEL), 'request body fragment leaked');
});

test('validation error: submitted values are not stored', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/zod' });
  assert.equal(res.statusCode, 400);
  assert.equal(audits.at(-1).newValue.error, 'Validation failed: shift invalid_enum_value');
  assert.ok(!JSON.stringify(audits).includes(SENTINEL));
});

test('Prisma pool timeout: code and failure kept, query arguments dropped', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/prisma-timeout' });
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().error, 'Database error');
  await tick();
  const a = audits.at(-1).newValue;
  assert.equal(a.code, 'P2024');
  assert.match(a.error, /^P2024: Timed out fetching a new connection/);
  assert.ok(!everything().includes('person@example.com'));
});

test('client disconnect: no audit row, alert or error-log entry; warning only', async () => {
  const counts = { audits: audits.length, sent: sent.length, file: fileText().length };
  const res = await app.inject({ method: 'GET', url: `/api/client-abort?token=${FAKE_JWT}` });
  assert.equal(res.statusCode, 499);
  await tick();
  assert.equal(audits.length, counts.audits);
  assert.equal(sent.length, counts.sent);
  assert.equal(fileText().length, counts.file);
  const warn = logLines.map((l) => JSON.parse(l)).find((l) => /client closed the request/.test(l.msg));
  assert.ok(warn);
  assert.equal(warn.route, '/api/client-abort');
  assert.ok(!everything().includes(FAKE_JWT));
});

test('upstream connection reset while the client is connected is still a server error', async () => {
  const before = audits.length;
  const res = await app.inject({ method: 'GET', url: '/api/upstream-reset' });
  assert.equal(res.statusCode, 500);
  await tick();
  assert.equal(audits.length, before + 1);
  assert.equal(audits.at(-1).newValue.code, 'ECONNRESET');
  assert.match(fileText(), /socket hang up \[GET \/api\/upstream-reset\]/);
});

test('rate-limit rejection: audited with a readable message, not written to the error log', async () => {
  const before = fileText();
  const res = await app.inject({ method: 'GET', url: '/api/limited' });
  assert.equal(res.statusCode, 429);
  const a = audits.at(-1).newValue;
  assert.equal(a.code, 429);
  assert.equal(a.statusCode, 429);
  assert.equal(a.error, 'Rate limit exceeded, retry in 1 minute');
  assert.equal(fileText(), before);
  assert.ok(!fileText().includes('] undefined'), 'no "undefined" entries');
});

test('request logs never contain query strings', () => {
  const requestLogs = logLines.map((l) => JSON.parse(l)).filter((l) => l.req);
  assert.ok(requestLogs.length > 0);
  for (const l of requestLogs) assert.ok(!String(l.req.url).includes('token='), `query leaked in request log: ${l.req.url}`);
  assert.ok(!logLines.join('').includes(FAKE_JWT));
});

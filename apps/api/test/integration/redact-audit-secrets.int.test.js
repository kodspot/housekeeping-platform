'use strict';

// Integration test for scripts/redact-audit-secrets.js on a disposable
// PostgreSQL database (INTEGRATION_DATABASE_URL). Fake tokens only.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiRkFLRSJ9.ZmFrZV9zaWduYXR1cmVfdmFsdWU';

let prisma;
const ids = {};

before(async () => {
  if (skip) return;
  const { PrismaClient } = require('@prisma/client');
  prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  await prisma.auditLog.deleteMany({ where: { actorType: 'redact-test' } });
  const make = async (key, action, newValue) => {
    const row = await prisma.auditLog.create({ data: { actorType: 'redact-test', action, newValue } });
    ids[key] = row.id;
  };
  await make('tokenUrl', 'api_error', { url: `/api/images/o/c/f.webp?token=${FAKE_JWT}`, method: 'GET', error: 'premature close', code: 'ERR_STREAM_PREMATURE_CLOSE', statusCode: 200 });
  await make('jwtInError', 'api_error', { url: '/api/x', method: 'GET', error: `jwt malformed ${FAKE_JWT}`, code: 'X', statusCode: 500 });
  await make('clean', 'api_error', { url: '/api/clean', method: 'POST', error: 'fine', code: 'P2024', statusCode: 500 });
  await make('noUrl', 'api_error', { error: `no url ${FAKE_JWT}`, code: 'Y' });
  await make('otherAction', 'login', { url: `/should/stay?token=${FAKE_JWT}` });
  for (let i = 0; i < 7; i++) await make(`bulk${i}`, 'api_error', { url: `/api/images/b${i}.webp?w=1&token=${FAKE_JWT}`, method: 'GET', error: 'e', code: 'Z', statusCode: 500 });
});

after(async () => {
  if (!prisma) return;
  await prisma.auditLog.deleteMany({ where: { actorType: 'redact-test' } });
  await prisma.$disconnect();
});

const get = async (key) => (await prisma.auditLog.findUnique({ where: { id: ids[key] } })).newValue;

test('counts are reported without changing anything (dry run)', { skip }, async () => {
  const { countAffected } = require('../../scripts/redact-audit-secrets');
  const c = await countAffected(prisma);
  assert.ok(c.urlWithToken >= 8, JSON.stringify(c));
  assert.ok(c.errorWithJwt >= 2, JSON.stringify(c));
  assert.ok((await get('tokenUrl')).url.includes(FAKE_JWT), 'dry run changed nothing');
});

test('apply removes tokens from api_error rows only and keeps every other field', { skip }, async () => {
  const { redactBatch, countAffected } = require('../../scripts/redact-audit-secrets');
  let total = 0;
  for (let guard = 0; guard < 50; guard++) {
    const n = await redactBatch(prisma, 3); // small batches exercise the loop
    if (n === 0) break;
    total += n;
  }
  assert.ok(total >= 10);

  assert.deepEqual(await get('tokenUrl'), { url: '/api/images/o/c/f.webp', method: 'GET', error: 'premature close', code: 'ERR_STREAM_PREMATURE_CLOSE', statusCode: 200 });
  assert.deepEqual(await get('jwtInError'), { url: '/api/x', method: 'GET', error: 'jwt malformed [REDACTED]', code: 'X', statusCode: 500 });
  assert.deepEqual(await get('clean'), { url: '/api/clean', method: 'POST', error: 'fine', code: 'P2024', statusCode: 500 });
  assert.deepEqual(await get('noUrl'), { error: 'no url [REDACTED]', code: 'Y' }, 'rows without url are not nulled or given a url');
  assert.equal((await get('otherAction')).url, `/should/stay?token=${FAKE_JWT}`, 'other actions untouched');
  assert.equal((await get('bulk6')).url, '/api/images/b6.webp');

  const after = await countAffected(prisma);
  assert.equal(after.urlWithQuery, 0);
  assert.equal(after.errorWithJwt, 0);
  assert.equal(await redactBatch(prisma, 500), 0, 'idempotent: nothing left to do');
});

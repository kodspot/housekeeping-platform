'use strict';

// Unit tests for src/lib/redact.js. All tokens here are fake.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const r = require('../src/lib/redact');

const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiRkFLRSJ9.ZmFrZV9zaWduYXR1cmVfdmFsdWU';

test('urlPath / redactUrl drop query strings and fragments', () => {
  assert.equal(r.urlPath(`/api/images/a/b.webp?token=${FAKE_JWT}`), '/api/images/a/b.webp');
  assert.equal(r.urlPath('/x#frag'), '/x');
  assert.equal(r.urlPath('/plain'), '/plain');
  assert.equal(r.redactUrl(`/api/images/a.webp?token=${FAKE_JWT}&x=1`), '/api/images/a.webp?[REDACTED]');
  assert.equal(r.redactUrl('/api/health'), '/api/health');
});

test('safeRequestTarget prefers the route template, else the path without query', () => {
  assert.equal(r.safeRequestTarget({ routeOptions: { url: '/api/public/review/:token' }, url: '/api/public/review/SECRETCAP' }), '/api/public/review/:token');
  assert.equal(r.safeRequestTarget({ routeOptions: {}, url: `/nope?token=${FAKE_JWT}` }), '/nope');
});

test('redactSecrets removes JWTs, secret query params and bearer tokens', () => {
  const s = r.redactSecrets(`GET /api/images/x.webp?size=1&token=${FAKE_JWT} Authorization: Bearer abc.def-ghi password=hunter2 key=K1`);
  assert.ok(!s.includes(FAKE_JWT));
  assert.ok(!s.includes('abc.def-ghi'));
  assert.ok(!s.includes('hunter2'));
  assert.ok(!s.includes('K1'));
  assert.ok(s.includes('size=1'), 'non-secret params are kept');
});

test('sanitizeText also masks emails and phone numbers', () => {
  const s = r.sanitizeText('user person@example.com phone +91 98765 43210');
  assert.ok(!s.includes('person@example.com'));
  assert.ok(!s.includes('98765'));
});

test('safeErrorMessage never echoes request input', () => {
  const parse = new SyntaxError(`Unexpected token 'S', ..."password": SENTINEL_FAKE"... is not valid JSON`);
  parse.statusCode = 400;
  assert.equal(r.safeErrorMessage(parse), 'Invalid request body');

  const empty = Object.assign(new Error('Body cannot be empty when content-type is set to application/json'), { code: 'FST_ERR_CTP_EMPTY_JSON_BODY', statusCode: 400 });
  assert.equal(r.safeErrorMessage(empty), 'Empty JSON request body');

  const zod = { name: 'ZodError', message: JSON.stringify([{ received: 'SENTINEL_ENUM' }]), errors: [{ path: ['shift'], code: 'invalid_enum_value', received: 'SENTINEL_ENUM' }] };
  assert.equal(r.safeErrorMessage(zod), 'Validation failed: shift invalid_enum_value');

  const validation = Object.assign(new Error('Invalid `prisma.user.create()` invocation: { data: { passwordHash: "SECRET_HASH" } }'), { name: 'PrismaClientValidationError' });
  assert.equal(r.safeErrorMessage(validation), 'Prisma validation error (details redacted)');

  const known = Object.assign(new Error('\nInvalid `prisma.user.findUnique()` invocation:\n{ where: { email: "person@example.com" } }\n\nTimed out fetching a new connection from the connection pool. (Current connection pool timeout: 10, connection limit: 3)'), { name: 'PrismaClientKnownRequestError', code: 'P2024' });
  const msg = r.safeErrorMessage(known);
  assert.match(msg, /^P2024: Timed out fetching a new connection/);
  assert.ok(!msg.includes('person@example.com'));

  assert.equal(r.safeErrorMessage(new Error(`boom ?token=${FAKE_JWT}`)), 'boom ?token=[REDACTED]');
  assert.equal(r.safeErrorMessage({ statusCode: 429, error: 'Too Many Requests', message: 'Rate limit exceeded' }), 'Rate limit exceeded');
  assert.equal(r.safeErrorMessage(undefined), 'Unknown error');
});

test('safeStackFrames keeps frames, drops the message line', () => {
  const e = new Error(`secret message ${FAKE_JWT}`);
  const frames = r.safeStackFrames(e);
  assert.ok(frames.startsWith('    at '));
  assert.ok(!frames.includes('secret message'));
  assert.ok(!frames.includes(FAKE_JWT));
});

test('isClientAbort: only when the client actually went away', () => {
  const abortErr = Object.assign(new Error('premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  assert.equal(r.isClientAbort(abortErr, { raw: { aborted: true } }, { raw: {} }), true);
  assert.equal(r.isClientAbort(abortErr, { raw: {} }, { raw: { destroyed: true } }), true);
  assert.equal(r.isClientAbort(abortErr, { raw: { socket: { destroyed: true } } }, { raw: {} }), true);
  // Upstream reset (e.g. object storage) while the client is still connected: a real server error.
  const upstream = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  assert.equal(r.isClientAbort(upstream, { raw: { socket: { destroyed: false } } }, { raw: { destroyed: false } }), false);
  // Unrelated error on an aborted request is still an error.
  assert.equal(r.isClientAbort(new Error('db down'), { raw: { aborted: true } }, { raw: {} }), false);
});

test('redactAuditValue cleans nested values without mutating the input', () => {
  const input = { url: `/api/images/o/c/f.webp?token=${FAKE_JWT}`, method: 'GET', error: `failed for ${FAKE_JWT}`, nested: { list: [`Bearer ${FAKE_JWT}`], path: '/a?b=c' }, code: 500, ok: null };
  const copy = JSON.parse(JSON.stringify(input));
  const out = r.redactAuditValue(input);
  assert.deepEqual(input, copy, 'input not mutated');
  assert.equal(out.url, '/api/images/o/c/f.webp?[REDACTED]');
  assert.ok(!JSON.stringify(out).includes(FAKE_JWT));
  assert.equal(out.nested.path, '/a?[REDACTED]');
  assert.equal(out.method, 'GET');
  assert.equal(out.code, 500);
  assert.equal(out.ok, null);
  assert.equal(r.redactAuditValue(null), null);
  assert.equal(r.redactAuditValue(undefined), undefined);
});

test('requestLogSerializer omits query strings', () => {
  const out = r.requestLogSerializer({ method: 'GET', url: `/api/images/x.webp?token=${FAKE_JWT}`, hostname: 'h', ip: '1.2.3.4', socket: { remotePort: 5 } });
  assert.deepEqual(out, { method: 'GET', url: '/api/images/x.webp?[REDACTED]', hostname: 'h', remoteAddress: '1.2.3.4', remotePort: 5 });
});

test('requestLogSerializer logs the route template when a path parameter is a token', () => {
  const secret = 'a'.repeat(64);
  const review = r.requestLogSerializer({ method: 'GET', url: `/api/public/review/${secret}`, routeOptions: { url: '/api/public/review/:token' }, hostname: 'h', ip: '1.2.3.4' });
  assert.equal(review.url, '/api/public/review/:token');
  const image = r.requestLogSerializer({ method: 'GET', url: `/api/public/review-image/${secret}?w=1`, routeOptions: { url: '/api/public/review-image/:token' } });
  assert.equal(image.url, '/api/public/review-image/:token');
  // Non-secret path parameters (QR codes printed on stickers) stay visible for debugging.
  const qr = r.requestLogSerializer({ method: 'GET', url: '/api/public/location/QR123?x=1', routeOptions: { url: '/api/public/location/:code' } });
  assert.equal(qr.url, '/api/public/location/QR123?[REDACTED]');
});

test('requestLogSerializer keeps review tokens out of the real Fastify request log', async () => {
  const { Writable } = require('node:stream');
  const lines = [];
  const stream = new Writable({ write(chunk, _enc, cb) { lines.push(chunk.toString()); cb(); } });
  const app = require('fastify')({ logger: { level: 'info', stream, serializers: { req: r.requestLogSerializer } } });
  app.get('/api/public/review/:token', async () => ({ ok: true }));
  const secret = 'b'.repeat(64);
  const res = await app.inject({ method: 'GET', url: `/api/public/review/${secret}?token=${FAKE_JWT}` });
  await app.close();
  assert.equal(res.statusCode, 200);
  const log = lines.join('');
  assert.match(log, /\/api\/public\/review\/:token/);
  assert.ok(!log.includes(secret), 'path token must not be logged');
  assert.ok(!log.includes(FAKE_JWT), 'query token must not be logged');
});

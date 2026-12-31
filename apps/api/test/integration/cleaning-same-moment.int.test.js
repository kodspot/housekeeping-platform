'use strict';

// Bug C7: two supervisors submitting the same room for the same round at the same moment were
// both saved. The "already cleaned" re-check inside the transaction is a read then a write with
// no lock, so two transactions could both read nothing and both write. Each room and round is
// now locked for the length of the check and the write.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, photo, orgId, worker, tokens;

function form(fields) {
  const boundary = `----c7${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submit = (token, roomId) => {
  const f = form({ locationId: roomId, shift: 'GENERAL', workerIds: JSON.stringify([worker.id]) });
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${token}` } });
};

before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Same Moment Hospital', slug: `c7-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: false } });
  orgId = org.id;
  const jwt = require('jsonwebtoken');
  tokens = [];
  for (const n of ['a', 'b']) {
    const sup = await prisma.user.create({ data: { orgId, name: `Sup ${n}`, email: `c7-${n}-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
    tokens.push(jwt.sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' }));
  }
  worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
  fakeS3.close();
});

test('two supervisors saving the same room and round at the same moment: one record, one "already cleaned"', { skip }, async () => {
  for (let i = 0; i < 20; i++) {
    const room = await prisma.location.create({ data: { orgId, name: `Room ${i}`, type: 'ROOM', qrCode: `C7${crypto.randomUUID().slice(0, 8).toUpperCase()}` } });
    const answers = await Promise.all(tokens.map((t) => submit(t, room.id)));
    const codes = answers.map((r) => r.statusCode).sort();
    const saved = await prisma.cleaningRecord.count({ where: { orgId, locationId: room.id } });
    assert.equal(saved, 1, `try ${i}: one record (answers ${codes.join(', ')})`);
    assert.deepEqual(codes, [200, 409], `try ${i}`);
  }
});

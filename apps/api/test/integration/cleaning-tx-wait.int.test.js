'use strict';

// Load check L5: at a short peak every database connection was busy, and a cleaning record's
// save waited only Prisma's default 2 s for one, then answered 500 (P2028). Its photos were
// already in the bucket, and the phone's outbox sends the whole record, photos included, again
// over slow 3G. A few seconds' wait for a connection now saves it the first time.
//
// The app gets a pool of one connection; another transaction holds it for 3 s from the moment
// the photo reaches the bucket, i.e. just before the record's own transaction starts.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const HOLD_MS = 3000;

let prisma, app, fakeS3, photo, orgId, worker, token, holding = null;

function form(fields) {
  const boundary = `----l5${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

// Takes the pool's only connection and resolves once it has it; lets it go after HOLD_MS.
function holdTheConnection() {
  return new Promise((entered) => {
    holding = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1`;
      entered();
      await new Promise((r) => setTimeout(r, HOLD_MS));
    }, { timeout: HOLD_MS + 5000 });
  });
}

before(async () => {
  if (skip) return;
  const url = new URL(DB_URL);
  url.searchParams.set('connection_limit', '1');
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3();
  const [store] = fakeS3.listeners('request');
  fakeS3.removeAllListeners('request');
  fakeS3.on('request', async (req, res) => {
    if (req.method === 'PUT' && !holding) await holdTheConnection();
    store(req, res);
  });
  fakeS3.listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: url.toString(), JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Busy Pool Hospital', slug: `l5-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: false } });
  orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `l5-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  token = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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
  await holding;
  await app.close();
  await prisma.$disconnect();
  fakeS3.close();
});

test('every connection busy for 3 s when the record is saved: it waits and is saved once', { skip }, async () => {
  const room = await prisma.location.create({ data: { orgId, name: 'Room 1', type: 'ROOM', qrCode: `L5${crypto.randomUUID().slice(0, 8).toUpperCase()}` } });
  const clientRef = crypto.randomUUID();
  const f = form({ locationId: room.id, shift: 'GENERAL', workerIds: JSON.stringify([worker.id]), clientRef });
  const res = await app.inject({ method: 'POST', url: '/api/cleaning-records', payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${token}` } });
  assert.ok(holding, 'the connection was held while the record was saved');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().clientRef, clientRef);
  await holding;
  assert.equal(await prisma.cleaningRecord.count({ where: { orgId, locationId: room.id } }), 1);
});

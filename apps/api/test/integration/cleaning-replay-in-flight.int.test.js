'use strict';

// Bug O2: the same cleaning record (same clientRef) sent twice at the same moment (two
// supervisor pages open, or a retry while the first copy is still being saved) got one 200
// and one 409 "already cleaned", so the phone showed a saved record as "not saved". A copy
// that finds the room already cleaned now looks for its own clientRef first.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, photo, A, B;

const ref = () => 'ref-' + crypto.randomUUID();
function form(fields) {
  const boundary = `----o2${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submit = (h, roomId, clientRef) => {
  const f = form({ locationId: roomId, shift: 'GENERAL', workerIds: JSON.stringify([h.worker.id]), ...(clientRef ? { clientRef } : {}) });
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${h.token}` } });
};
const newRoom = (h) => prisma.location.create({ data: { orgId: h.orgId, name: 'Room', type: 'ROOM', qrCode: `O2${crypto.randomUUID().slice(0, 8).toUpperCase()}` } });

async function hospital(label) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: `Replay ${label}`, slug: `o2-${label}-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: false } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: `Sup ${label}`, email: `o2-${label}-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  return {
    orgId: org.id,
    worker: await prisma.worker.create({ data: { orgId: org.id, name: 'Asha' } }),
    token: require('jsonwebtoken').sign({ userId: sup.id, orgId: org.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' })
  };
}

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
  A = await hospital('a');
  B = await hospital('b');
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

test('the same record sent twice at the same moment: both answered with the one saved record', { skip }, async () => {
  for (let i = 0; i < 20; i++) {
    const room = await newRoom(A);
    const clientRef = ref();
    const answers = await Promise.all([submit(A, room.id, clientRef), submit(A, room.id, clientRef)]);
    assert.deepEqual(answers.map((r) => r.statusCode), [200, 200], `try ${i}: ${answers.map((r) => r.body.slice(0, 120)).join(' | ')}`);
    assert.equal(answers[0].json().id, answers[1].json().id, `try ${i}: the same record`);
    assert.equal(await prisma.cleaningRecord.count({ where: { orgId: A.orgId, locationId: room.id } }), 1, `try ${i}: one record`);
  }
});

test('two different records (two phones) for the same room and round at the same moment: still one "already cleaned" (bug C7)', { skip }, async () => {
  for (let i = 0; i < 10; i++) {
    const room = await newRoom(A);
    const answers = await Promise.all([submit(A, room.id, ref()), submit(A, room.id, ref())]);
    assert.deepEqual(answers.map((r) => r.statusCode).sort(), [200, 409], `try ${i}`);
    assert.equal(await prisma.cleaningRecord.count({ where: { orgId: A.orgId, locationId: room.id } }), 1, `try ${i}: one record`);
  }
});

test('hospital wall: another hospital\'s record with the same clientRef never answers an "already cleaned"', { skip }, async () => {
  const clientRef = ref();
  const mine = await submit(A, (await newRoom(A)).id, clientRef);
  assert.equal(mine.statusCode, 200, mine.body);
  // Hospital B's room is already cleaned for the round; B's phone sends the same clientRef.
  const theirRoom = await newRoom(B);
  assert.equal((await submit(B, theirRoom.id)).statusCode, 200);
  const res = await submit(B, theirRoom.id, clientRef);
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().code, 'DUPLICATE_CLEANING');
  assert.ok(!res.body.includes(mine.json().id), 'nothing of hospital A in the answer');
  assert.equal(await prisma.cleaningRecord.count({ where: { orgId: B.orgId, clientRef } }), 0);
});

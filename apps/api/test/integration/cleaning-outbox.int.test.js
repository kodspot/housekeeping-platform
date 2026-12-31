'use strict';

// Cleaning records sent later from the phone's outbox (plan P2, owner OK 2026-12-07).
// - clientRef: a number the phone gives each record, so a record sent twice (retry after a
//   lost answer, two open pages) is saved once.
// - submittedAt / sentAt: when Submit was pressed and when the phone sent it, both by the
//   phone's clock. The server uses only the difference (how long the record waited), so a
//   wrong or changed phone clock does not move the time. The round, late and same-day
//   checks, and cleanedAt, use arrival minus that wait (up to 24 hours; otherwise arrival).
//
// The clock stands still during the test. Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FIXED_NOW = Date.parse('2026-09-17T06:30:00.000Z');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}

let prisma, app, fakeS3, photo, room, worker, adminToken, supToken, other;

function cleaningForm(fields) {
  const boundary = `----c2${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submit = (fields, who = { token: () => supToken, room: () => room, worker: () => worker }) => {
  const form = cleaningForm({ locationId: who.room().id, workerIds: JSON.stringify([who.worker().id]), ...fields });
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: form.payload, headers: { ...form.headers, authorization: `Bearer ${who.token()}` } });
};
const asOther = { token: () => other.supToken, room: () => other.room, worker: () => other.worker };
const setAfternoon = (startHour, endHour) => app.inject({
  method: 'PUT', url: '/api/shift-config', headers: { authorization: `Bearer ${adminToken}` },
  payload: { shifts: [{ shift: 'AFTERNOON', startHour, startMin: 0, endHour, endMin: 0 }] }
});

before(async () => {
  if (skip) return;
  global.Date = FixedDate;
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
  const org = await prisma.organization.create({ data: { name: 'Outbox Hospital', slug: `outbox-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `outbox-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: 'Sup', email: `outbox-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  worker = await prisma.worker.create({ data: { orgId: org.id, name: 'Asha' } });
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 2', type: 'ROOM', qrCode: `OUTBOX${tag.toUpperCase()}` } });
  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  supToken = jwt.sign({ userId: sup.id, orgId: org.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  // A second hospital, for the hospital wall.
  const org2 = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `other-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true } });
  const sup2 = await prisma.user.create({ data: { orgId: org2.id, name: 'Sup B', email: `other-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  other = {
    supToken: jwt.sign({ userId: sup2.id, orgId: org2.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
    worker: await prisma.worker.create({ data: { orgId: org2.id, name: 'Ravi' } }),
    room: await prisma.location.create({ data: { orgId: org2.id, name: 'Ward 9', type: 'ROOM', qrCode: `OTHER${tag.toUpperCase()}` } })
  };
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
  fakeS3.close();
});


const ref = () => 'ref-' + crypto.randomUUID();
const HOUR = 3600 * 1000;

test('the same record sent twice (same clientRef) is saved once', { skip }, async () => {
  const clientRef = ref();
  const first = await submit({ shift: 'GENERAL', clientRef });
  assert.equal(first.statusCode, 200, first.body);
  const again = await submit({ shift: 'GENERAL', clientRef });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().id, first.json().id);
  assert.equal(await prisma.cleaningRecord.count({ where: { clientRef } }), 1);
});

test('a record pressed inside its round is on time even if it arrives after the round', { skip }, async () => {
  const hour = Math.floor(((Date.now() + 5.5 * 3600 * 1000) % 86400000) / 3600000); // the hour in India, as the server reads it (bug C11)
  // Afternoon ran from 3 h ago until 1 h ago; Submit was pressed 2 h ago. This phone's
  // clock is 5 hours behind: only the 2 hours of waiting count.
  assert.equal((await setAfternoon(hour - 3, hour - 1)).statusCode, 200);
  const phoneNow = Date.now() - 5 * HOUR;
  const res = await submit({ shift: 'AFTERNOON', clientRef: ref(), submittedAt: String(phoneNow - 2 * HOUR), sentAt: String(phoneNow) });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().isLate, false);
  assert.equal(new Date(res.json().cleanedAt).getTime(), Date.now() - 2 * HOUR);
  // Without the phone's time the same record is judged at arrival: late, reason needed.
  const plain = await submit({ shift: 'AFTERNOON' });
  assert.equal(plain.json().code, 'SHIFT_MISMATCH');
});

test('setting the phone clock back does not make a record earlier; waits over a week are not used', { skip }, async () => {
  // Phone clock set back 4 hours just before Submit, sent at once: still "now".
  const now = Date.now();
  const setBack = await submit({ shift: 'GENERAL', clientRef: ref(), submittedAt: String(now - 4 * HOUR), sentAt: String(now - 4 * HOUR) });
  assert.equal(new Date(setBack.json().cleanedAt).getTime(), now);
  for (const [pressedAt, sentAt] of [[now - 169 * HOUR, now], [now + HOUR, now], [now - HOUR, undefined]]) {
    const res = await submit({ shift: 'GENERAL', clientRef: ref(), submittedAt: String(pressedAt), ...(sentAt ? { sentAt: String(sentAt) } : {}) });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(new Date(res.json().cleanedAt).getTime(), Date.now());
  }
});

test('hospital wall: another hospital using the same clientRef gets its own record', { skip }, async () => {
  const clientRef = ref();
  const mine = await submit({ shift: 'GENERAL', clientRef });
  const theirs = await submit({ shift: 'GENERAL', clientRef }, asOther);
  assert.equal(theirs.statusCode, 200, theirs.body);
  assert.notEqual(theirs.json().id, mine.json().id);
  assert.equal(theirs.json().location.id, other.room.id);
});

test('a malformed clientRef is refused', { skip }, async () => {
  const res = await submit({ shift: 'GENERAL', clientRef: 'bad ref <x>' });
  assert.equal(res.statusCode, 400);
});

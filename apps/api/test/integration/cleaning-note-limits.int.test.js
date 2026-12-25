'use strict';

// Master audit M53: a cleaning record's note and late reason had no length limit on the server
// (the cleaning page has allowed at most 500 characters in each box since the start). The
// server now refuses longer ones with a 400, as the page does. Records already saved are not
// touched: one sent again from the phone's outbox is still answered with the saved copy.
//
// The clock stands still during the test (17 Sep 2026, 12:00 India time). Needs a disposable,
// migrated PostgreSQL database:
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

let prisma, app, fakeS3, photo, orgId, room, worker, supId, supToken, adminToken, other;

function cleaningForm(fields) {
  const boundary = `----m53${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submit = (fields, token = supToken, loc = room, w = worker) => {
  const form = cleaningForm({ locationId: loc.id, workerIds: JSON.stringify([w.id]), clientRef: `m53-${crypto.randomUUID()}`, ...fields });
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: form.payload, headers: { ...form.headers, authorization: `Bearer ${token}` } });
};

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
  const org = await prisma.organization.create({ data: { name: 'Notes Hospital', slug: `m53-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `m53-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `m53-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  supId = sup.id;
  worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  room = await prisma.location.create({ data: { orgId, name: 'Ward 3', type: 'ROOM', qrCode: `MNOTE${tag.toUpperCase()}` } });
  const jwt = require('jsonwebtoken');
  adminToken = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  supToken = jwt.sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const org2 = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `m53-other-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true } });
  const sup2 = await prisma.user.create({ data: { orgId: org2.id, name: 'Sup B', email: `m53-other-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  other = {
    token: jwt.sign({ userId: sup2.id, orgId: org2.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
    worker: await prisma.worker.create({ data: { orgId: org2.id, name: 'Ravi' } })
  };
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
  // The afternoon round is 09:00-11:00 here: at 12:00 a record for it is late and needs a reason.
  const res = await app.inject({ method: 'PUT', url: '/api/shift-config', headers: { authorization: `Bearer ${adminToken}` },
    payload: { shifts: [{ shift: 'AFTERNOON', startHour: 9, startMin: 0, endHour: 11, endMin: 0 }] } });
  assert.equal(res.statusCode, 200, res.body);
});

after(async () => {
  global.Date = RealDate;
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
  fakeS3.close();
});

const saved = () => prisma.cleaningRecord.count({ where: { orgId } });

test('a note of 501 characters is refused with 400 and nothing is saved', { skip }, async () => {
  const before = await saved();
  const res = await submit({ notes: 'n'.repeat(501) });
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /500/);
  assert.equal(await saved(), before);
});

test('a late reason of 501 characters is refused with 400 and nothing is saved', { skip }, async () => {
  const before = await saved();
  const res = await submit({ shift: 'AFTERNOON', lateReason: 'r'.repeat(501) });
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /500/);
  assert.equal(await saved(), before);
});

test('500 characters in each (the page\'s limit) are saved as before', { skip }, async () => {
  const res = await submit({ shift: 'AFTERNOON', notes: 'n'.repeat(500), lateReason: 'r'.repeat(500) });
  assert.ok(res.statusCode < 300, res.body);
  const rec = await prisma.cleaningRecord.findUnique({ where: { id: res.json().id } });
  assert.equal(rec.notes.length, 500);
  assert.equal(rec.lateReason.length, 500);
  assert.equal(rec.isLate, true);
});

// The browser sends every line break of a multipart text field as CRLF; the page's maxlength
// counts it as one character. 500 on the page must not be refused as 510.
test('500 characters with line breaks (sent as CRLF) are saved; 501 are refused', { skip }, async () => {
  const text = (n) => 'x'.repeat(n - 10) + '\r\n'.repeat(10);
  const ok = await submit({ shift: 'AFTERNOON', notes: text(500), lateReason: text(500) });
  assert.ok(ok.statusCode < 300, ok.body);
  const tooLong = await submit({ shift: 'AFTERNOON', notes: text(501), lateReason: text(500) });
  assert.equal(tooLong.statusCode, 400, tooLong.body);
  const lateTooLong = await submit({ shift: 'AFTERNOON', notes: text(500), lateReason: text(501) });
  assert.equal(lateTooLong.statusCode, 400, lateTooLong.body);
});

test('an old record with a longer note, sent again from the outbox, is answered with the saved copy', { skip }, async () => {
  const clientRef = `m53-old-${crypto.randomUUID()}`;
  const old = await prisma.cleaningRecord.create({ data: {
    orgId, locationId: room.id, supervisorId: supId, notes: 'o'.repeat(800), clientRef, workers: { connect: [{ id: worker.id }] }
  } });
  const res = await submit({ notes: 'o'.repeat(800), clientRef });
  assert.ok(res.statusCode < 300, res.body);
  assert.equal(res.json().id, old.id);
  assert.equal((await prisma.cleaningRecord.findUnique({ where: { id: old.id } })).notes.length, 800);
});

test('another hospital\'s supervisor cannot submit for this room (hospital wall)', { skip }, async () => {
  const res = await submit({ notes: 'ok' }, other.token, room, other.worker);
  assert.equal(res.statusCode, 404, res.body);
});

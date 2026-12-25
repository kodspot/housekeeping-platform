'use strict';

// Bug O1: a record from the phone is judged at the moment Submit was pressed, that is its
// arrival minus how long the phone held it. The phone measures that wait just before it
// starts sending, so the arrival is when the request came in, not when its photo finished
// uploading (tens of seconds on slow 3G). Here every request's body takes 40 s to arrive:
// a fixed clock that a test-only hook moves forward between the request's start and its body.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const UPLOAD_MS = 40 * 1000;
const RealDate = Date;
let clock = RealDate.parse('2026-09-17T06:30:00.000Z');
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(clock); else super(...args); }
  static now() { return clock; }
}
const setClock = (iso) => { clock = RealDate.parse(iso); };

let prisma, app, fakeS3, photo, supToken, worker, room, floor;

const ref = () => 'ref-' + crypto.randomUUID();
function form(fields) {
  const boundary = `----o1${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const withPhoto = (url, fields) => {
  const f = form(fields);
  return app.inject({ method: 'POST', url, payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${supToken}` } });
};
const json = (url, payload) => app.inject({ method: 'POST', url, payload, headers: { authorization: `Bearer ${supToken}` } });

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
  const TAG = tag.toUpperCase();
  const org = await prisma.organization.create({ data: { name: 'Slow Upload Hospital', slug: `o1-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true } });
  const orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `o1-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  // A room with no floor above it (no check-in needed) and a daily schedule (can be marked empty).
  room = await prisma.location.create({ data: { orgId, name: 'Ward 3', type: 'ROOM', qrCode: `O1R${TAG}` } });
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: room.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  floor = await prisma.location.create({ data: { orgId, name: 'Floor 1', type: 'FLOOR', qrCode: `O1F${TAG}` } });
  await prisma.orgSetting.createMany({ data: [
    { orgId, key: 'cleaning.vacantRooms', value: true },
    { orgId, key: 'supervisor.floorCheckInRequired', value: true }
  ] });
  supToken = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1d' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  app.addHook('preParsing', async () => { clock += UPLOAD_MS; }); // the body arrives 40 s after the request starts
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

test('cleaning pressed 20 s before its round ends, photo uploaded for 40 s: on time, at the press', { skip }, async () => {
  setClock('2026-09-17T08:29:40.000Z'); // 13:59:40 India time; the morning round ends at 14:00
  const phone = Date.now() - 5 * 3600000; // the phone's own clock is wrong: only its wait (none) counts
  const res = await withPhoto('/api/cleaning-records', {
    locationId: room.id, shift: 'MORNING', workerIds: JSON.stringify([worker.id]),
    clientRef: ref(), submittedAt: String(phone), sentAt: String(phone)
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().isLate, false);
  assert.equal(res.json().cleanedAt, '2026-09-17T08:29:40.000Z');
});

test('a floor check-in scanned at 23:59:40 and sent at once stays on that India date', { skip }, async () => {
  setClock('2026-09-17T18:29:40.000Z'); // 23:59:40 India time
  const res = await json('/api/floor-check-ins', { locationId: floor.id, scannedAgoMs: 0, clientRef: ref() });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().checkIn.scannedAt, '2026-09-17T18:29:40.000Z');
  assert.equal(res.json().checkIn.date, '2026-09-17T00:00:00.000Z');
});

test('"Room empty" pressed at 13:59:40 with a 40 s photo upload is empty before the 14:00 round; "Patient is here" at the press too', { skip }, async () => {
  setClock('2026-09-17T08:29:40.000Z');
  const res = await withPhoto('/api/room-vacancies', { locationId: room.id, clientRef: ref(), agoMs: '0' });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().vacancy.vacantAt, '2026-09-17T08:29:40.000Z');
  setClock('2026-09-17T09:00:00.000Z');
  const occupied = await json('/api/room-vacancies/occupied', { locationId: room.id, agoMs: 0 });
  assert.equal(occupied.statusCode, 200, occupied.body);
  assert.equal(occupied.json().ended, 1);
  const row = await prisma.roomVacancy.findUnique({ where: { id: res.json().vacancy.id } });
  assert.equal(row.occupiedAt.toISOString(), '2026-09-17T09:00:00.000Z');
});

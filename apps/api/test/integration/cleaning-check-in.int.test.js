'use strict';

// Floor check-in enforced on cleaning (step 3; owner decisions 2026-12-23). With the
// hospital's setting on, a supervisor submits cleaning for a room under a FLOOR only while
// checked in on that floor, judged at the moment Submit was pressed. Never refused: setting
// off, rooms with no floor above, records pressed before the setting was switched on.
// With "a room's QR counts", the room itself checks the supervisor in.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, photo, org, room, lobby, worker, sups, otherSupToken;

function cleaningForm(fields) {
  const boundary = `----ci${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submit = (token, place = room, fields = {}) => {
  const form = cleaningForm({ locationId: place.id, workerIds: JSON.stringify([worker.id]), shift: 'GENERAL', ...fields });
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: form.payload, headers: { ...form.headers, authorization: `Bearer ${token}` } });
};
const call = (method, url, token, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
const setSetting = (key, value) => prisma.orgSetting.upsert({
  where: { orgId_key: { orgId: org.id, key } }, create: { orgId: org.id, key, value }, update: { value }
});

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
  org = await prisma.organization.create({ data: { name: 'Enforce Hospital', slug: `enforce-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning: true, attendanceMode: 'semi' } });
  const jwt = require('jsonwebtoken');
  const supToken = async (name) => {
    const u = await prisma.user.create({ data: { orgId: org.id, name, role: 'SUPERVISOR', email: `${name}-${tag}@example.invalid`, passwordHash: 'x' } });
    return jwt.sign({ userId: u.id, orgId: org.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  };
  sups = { off: await supToken('off'), ravi: await supToken('ravi'), late: await supToken('late'), roomqr: await supToken('roomqr') };
  worker = await prisma.worker.create({ data: { orgId: org.id, name: 'Asha' } });
  const loc = (name, type, parentId) => prisma.location.create({ data: { orgId: org.id, name, type, parentId, qrCode: `EN${tag}${name.replace(/\W/g, '')}`.slice(0, 20) } });
  const building = await loc('Main', 'BUILDING');
  const floor2 = await loc('Floor 2', 'FLOOR', building.id);
  room = await loc('Ward 201', 'ROOM', floor2.id);
  lobby = await loc('Lobby', 'LOBBY', building.id);

  const org2 = await prisma.organization.create({ data: { name: 'Other', slug: `enf-other-${tag}` } });
  const u2 = await prisma.user.create({ data: { orgId: org2.id, name: 'B', role: 'SUPERVISOR', email: `b-${tag}@example.invalid`, passwordHash: 'x' } });
  otherSupToken = jwt.sign({ userId: u2.id, orgId: org2.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });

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

test('setting off (the live hospital): cleaning works without any check-in', { skip }, async () => {
  const res = await submit(sups.off);
  assert.ok(res.statusCode < 300, res.body);
});

test('setting on: refused until checked in on the floor, then accepted', { skip }, async () => {
  await setSetting('supervisor.floorCheckInRequired', true);
  const before = await prisma.cleaningRecord.count({ where: { orgId: org.id } });
  const refused = await submit(sups.ravi);
  assert.equal(refused.statusCode, 409, refused.body);
  assert.equal(refused.json().code, 'CHECK_IN_REQUIRED');
  assert.equal(refused.json().floorName, 'Main → Floor 2');
  assert.equal(await prisma.cleaningRecord.count({ where: { orgId: org.id } }), before, 'no record saved');

  const needed = (await call('GET', `/api/floor-check-ins/needed?locationId=${room.id}`, sups.ravi)).json();
  assert.deepEqual(needed, { needed: true, floorId: needed.floorId, floorName: 'Main → Floor 2', roomQrChecksIn: false });

  const floorId = refused.json().floorId;
  const ci = await call('POST', '/api/floor-check-ins', sups.ravi, { locationId: floorId });
  assert.equal(ci.statusCode, 201, ci.body);
  assert.deepEqual((await call('GET', `/api/floor-check-ins/needed?locationId=${room.id}`, sups.ravi)).json(), { needed: false });
  const ok = await submit(sups.ravi);
  assert.ok(ok.statusCode < 300, ok.body);
});

test('a place with no floor above it needs no check-in', { skip }, async () => {
  const res = await submit(sups.late, lobby);
  assert.ok(res.statusCode < 300, res.body);
});

test('a record pressed before the setting was switched on is not refused when it arrives later', { skip }, async () => {
  await setSetting('supervisor.floorCheckInRequired', false);
  await setSetting('supervisor.floorCheckInRequired', true); // switched on now
  const sentAt = Date.now();
  const res = await submit(sups.late, room, { submittedAt: String(sentAt - 10 * 60000), sentAt: String(sentAt) }); // pressed 10 min ago
  assert.ok(res.statusCode < 300, res.body);
  const now = await submit(sups.late);
  assert.equal(now.statusCode, 409, 'pressed now: refused');
});

test('"a room\'s QR counts": cleaning the room checks the supervisor in on its floor', { skip }, async () => {
  await setSetting('supervisor.roomQrChecksIn', true);
  const res = await submit(sups.roomqr);
  assert.ok(res.statusCode < 300, res.body);
  const made = await prisma.floorCheckIn.findMany({ where: { orgId: org.id, method: 'ROOM_QR' } });
  assert.equal(made.length, 1);
  assert.ok(await submit(sups.roomqr).then((r) => r.statusCode < 300), 'second room: already covered');
  assert.equal(await prisma.floorCheckIn.count({ where: { orgId: org.id, method: 'ROOM_QR' } }), 1, 'no second check-in');
  await setSetting('supervisor.roomQrChecksIn', false);
});

test('hospital wall: another hospital\'s supervisor learns nothing about this hospital\'s room', { skip }, async () => {
  const res = await call('GET', `/api/floor-check-ins/needed?locationId=${room.id}`, otherSupToken);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { needed: false });
});

test('selfie on every floor: a supervisor adds a selfie to their own check-in, once', { skip }, async () => {
  const photoForm = () => {
    const boundary = `----sf${crypto.randomUUID()}`;
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="selfie.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  };
  const upload = (token, id) => { const f = photoForm(); return app.inject({ method: 'POST', url: `/api/floor-check-ins/${id}/photo`, payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${token}` } }); };
  const ci = await call('POST', '/api/floor-check-ins', sups.late, { locationId: room.parentId });
  assert.equal(ci.statusCode, 201, ci.body);
  const id = ci.json().checkIn.id;

  assert.equal((await upload(sups.ravi, id)).statusCode, 404, 'not someone else\'s check-in');
  assert.equal((await upload(otherSupToken, id)).statusCode, 404, 'hospital wall');
  const ok = await upload(sups.late, id);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.match(ok.json().checkIn.photoUrl, new RegExp(`^/images/uploads/${org.id}/`));
  assert.equal((await upload(sups.late, id)).statusCode, 409, 'one selfie per check-in');
  let logged = null; // audit rows are written without waiting (lib/audit.js): up to 2 s
  for (let i = 0; i < 20 && !logged; i++) {
    logged = await prisma.auditLog.findFirst({ where: { orgId: org.id, action: 'floor_check_in_photo', entityId: id } });
    if (!logged) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(logged, 'audit row written');
});

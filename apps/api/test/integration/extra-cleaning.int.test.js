'use strict';

// Extra cleaning (owner 2026-12-30). A room that already has its round's record may be cleaned
// again after a spill, a discharge or a complaint. The supervisor records it with a reason; it
// is kept as its own record, in every hospital, and never counts as a second round or as
// another round's cleaning. Without a reason a second record is refused as before.
//
// The clock stands still (17 Sep 2026, 12:00 India time). Needs a disposable, migrated
// PostgreSQL database: INTEGRATION_DATABASE_URL=postgresql://... npm test. Skipped otherwise.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let FIXED_NOW = Date.parse('2026-09-17T06:30:00.000Z'); // a review test moves the clock on, and back
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}
let prisma, app, fakeS3, photo, A, B, loose;

function cleaningForm(fields) {
  const boundary = `----xc${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const submit = (h, room, fields = {}) => {
  const form = cleaningForm({ locationId: room.id, workerIds: JSON.stringify([h.worker.id]), shift: 'MORNING', clientRef: 'ref-' + crypto.randomUUID(), ...fields });
  return app.inject({ method: 'POST', url: '/api/cleaning-records', payload: form.payload, headers: { ...form.headers, authorization: `Bearer ${h.sup}` } });
};
const get = (h, url) => app.inject({ method: 'GET', url: '/api/' + url, headers: { authorization: `Bearer ${h.admin}` } });

async function hospital(name, allowDuplicateCleaning) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${tag}`, enabledModules: ['hk'], allowDuplicateCleaning } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `xa-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Meena', email: `xs-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  const rooms = [];
  for (const n of ['Ward 1', 'Ward 2', 'Ward 3']) {
    const room = await prisma.location.create({ data: { orgId, name: n, type: 'ROOM', qrCode: `X${tag}${n.replace(' ', '')}`.toUpperCase() } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: room.id, frequency: 'TWICE_DAILY', shifts: n === 'Ward 3' ? ['NIGHT'] : ['MORNING', 'EVENING'] } });
    rooms.push(room);
  }
  const jwt = require('jsonwebtoken');
  const sign = (u) => jwt.sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, supUser: sup, worker, rooms, admin: sign(admin), sup: sign(sup), again: () => ({ orgId, supUser: sup, worker, rooms, admin: sign(admin), sup: sign(sup) }) }; // again(): fresh sign-ins after the clock moved
}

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
  A = await hospital('Extra strict', false);
  B = await hospital('Extra other', false);
  loose = await hospital('Extra loose', true);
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

const heatDay = async (h, room, date) => {
  const res = await get(h, `analytics/room-heatmap?from=${date}&to=${date}`);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const d = res.json().locations.find(r => r.id === room.id).days[0];
  return [d.done, d.required];
};

test('a second record in the same round is refused without a reason and kept as an extra cleaning with one', { skip }, async () => {
  const [ward1, ward2] = A.rooms;
  const first = await submit(A, ward1);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().extraReason, null);
  const again = await submit(A, ward1);
  assert.deepEqual([again.statusCode, again.json().code, again.json().canBeExtra], [409, 'DUPLICATE_CLEANING', true]);
  assert.match(again.json().error, /tick "Extra cleaning"/);
  const extra = await submit(A, ward1, { extraReason: 'SPILL' });
  assert.equal(extra.statusCode, 200, extra.body);
  assert.equal(extra.json().extraReason, 'SPILL');
  assert.equal((await submit(A, ward1, { extraReason: 'COMPLAINT' })).statusCode, 200, 'as often as it happens');
  assert.equal((await submit(A, ward1, { extraReason: 'BECAUSE' })).statusCode, 400);
  // A reason sent for a room not yet cleaned in this round: it is simply the round's cleaning.
  const normal = await submit(A, ward2, { extraReason: 'DISCHARGE' });
  assert.deepEqual([normal.statusCode, normal.json().extraReason], [200, null]);
  const rows = await prisma.cleaningRecord.findMany({ where: { orgId: A.orgId }, select: { extraReason: true }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(rows.map(r => r.extraReason), [null, 'SPILL', 'COMPLAINT', null]);
});

test('extras are records, never rounds: the round counts stay 1 of 1 while the record lists show them', { skip }, async () => {
  const [ward1] = A.rooms;
  assert.deepEqual(await heatDay(A, ward1, '2026-09-17'), [1, 1], 'the morning round is done once; the evening round has not started');
  const list = (await get(A, 'cleaning-records?limit=50')).json();
  assert.equal(list.total, 4);
  assert.deepEqual(list.records.filter(r => r.extraReason).map(r => r.extraReason).sort(), ['COMPLAINT', 'SPILL']);
  const csv = (await get(A, 'cleaning-records/export?from=2026-09-17&to=2026-09-17')).body.split('\n');
  assert.ok(csv[0].endsWith(',Extra Cleaning'));
  assert.deepEqual(csv.slice(1).map(l => l.split(',').pop()).sort(), ['', '', 'COMPLAINT', 'SPILL']);
});

test('an extra cleaning after midnight does not make the next night\'s round look done', { skip }, async () => {
  const ward3 = A.rooms[2]; // night round only (22:00 to 06:00)
  const at = (iso) => new Date(iso);
  const rec = (cleanedAt, extraReason) => prisma.cleaningRecord.create({ data: { orgId: A.orgId, locationId: ward3.id, supervisorId: A.supUser.id, shift: 'NIGHT', cleanedAt, extraReason } });
  await rec(at('2026-09-14T17:30:00Z'), null);     // 14 Sep, 23:00: the night's own record
  await rec(at('2026-09-14T19:30:00Z'), 'SPILL');  // 15 Sep, 01:00: cleaned again in the same night
  assert.deepEqual(await heatDay(A, ward3, '2026-09-14'), [1, 1]);
  assert.deepEqual(await heatDay(A, ward3, '2026-09-15'), [0, 1], 'the night that began on the 15th was not cleaned');
});

test('a hospital that allows duplicates is as before without a reason, and may give one', { skip }, async () => {
  const [ward1] = loose.rooms;
  assert.equal((await submit(loose, ward1)).statusCode, 200);
  const second = await submit(loose, ward1);
  assert.deepEqual([second.statusCode, second.json().extraReason], [200, null], 'as before: accepted, no reason asked');
  const third = await submit(loose, ward1, { extraReason: 'DISCHARGE' });
  assert.deepEqual([third.statusCode, third.json().extraReason], [200, 'DISCHARGE']);
});

test('another hospital cannot record an extra cleaning for this hospital\'s room', { skip }, async () => {
  const res = await submit(B, A.rooms[0], { extraReason: 'SPILL' });
  assert.equal(res.statusCode, 404);
  assert.equal(await prisma.cleaningRecord.count({ where: { orgId: B.orgId } }), 0);
});

// ── Independent review, 30 Dec 2026 ──
test('review: an extra cleaning is never "late": no late reason is asked outside the round\'s hours', { skip }, async () => {
  const noon = FIXED_NOW;
  FIXED_NOW = Date.parse('2026-09-17T11:00:00.000Z'); // 16:30: the morning round ended at 14:00
  try {
    const now = A.again(), ward2 = A.rooms[1]; // its morning round has its record
    const res = await submit(now, ward2, { extraReason: 'SPILL' });
    assert.equal(res.statusCode, 200, res.body);
    const saved = await prisma.cleaningRecord.findUnique({ where: { id: res.json().id } });
    assert.deepEqual([saved.extraReason, saved.isLate, saved.lateReason], ['SPILL', false, null]);
    // The round's own record outside its hours still needs its reason, as before.
    const late = await submit(now, A.rooms[2], { shift: 'MORNING' });
    assert.deepEqual([late.statusCode, late.json().code], [400, 'SHIFT_MISMATCH']);
  } finally { FIXED_NOW = noon; }
});

test('review: an extra cleaning after midnight never makes a night round done: Room status, Dashboard and the period report', { skip }, async () => {
  const ward3 = A.rooms[2]; // night round only (22:00 to 06:00)
  const rec = (iso, extraReason) => prisma.cleaningRecord.create({ data: { orgId: A.orgId, locationId: ward3.id, supervisorId: A.supUser.id, shift: 'NIGHT', cleanedAt: new Date(iso), extraReason } });
  await rec('2026-09-16T17:30:00Z', null);    // 16 Sep, 23:00: last night's own record
  await rec('2026-09-16T19:30:00Z', 'SPILL'); // 17 Sep, 01:00: cleaned again in the same night
  const noon = FIXED_NOW;
  FIXED_NOW = Date.parse('2026-09-17T17:30:00.000Z'); // 17 Sep, 23:00: tonight's round is running, nothing recorded
  try {
    const now = A.again();
    const room = (await get(now, 'analytics/room-status')).json().find(r => r.id === ward3.id);
    assert.deepEqual([room.status, room.completedShifts], ['NOT_CLEANED', []], 'Room status');
    assert.deepEqual((await get(now, 'analytics/dashboard')).json().shiftProgress.NIGHT, { required: 1, done: 0, upcoming: 0 }, 'Dashboard');
    assert.deepEqual(await heatDay(now, ward3, '2026-09-16'), [1, 1], 'last night was done once');
    // The period report counts by day: on the 15th the room has one record (the extra, 01:00) and no round done.
    const rep = (await get(now, 'analytics/report?from=2026-09-15&to=2026-09-15')).json();
    const inReport = rep.locationBreakdown.find(l => l.id === ward3.id);
    assert.deepEqual([rep.shiftCompletion.NIGHT, inReport.cleaned, inReport.done], [{ required: 1, done: 0, rate: 0 }, 1, 0], 'Report');
  } finally { FIXED_NOW = noon; }
});

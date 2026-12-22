'use strict';

// Floor check-in API (owner decisions 2026-12-23): a supervisor checks in on a FLOOR by its
// poster, or by a room under it when the hospital allows that; the phone reads the rules and
// today's check-ins. Off when the setting is off or attendance mode is off.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, org, sup, supToken, adminToken, building, floor2, room201, lobby;

const call = (method, url, payload, token = supToken) =>
  app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
const setSetting = (key, value) => prisma.orgSetting.upsert({
  where: { orgId_key: { orgId: org.id, key } }, create: { orgId: org.id, key, value }, update: { value }
});

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  org = await prisma.organization.create({ data: { name: 'Check-in Hospital', slug: `checkin-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  sup = await prisma.user.create({ data: { orgId, name: 'Ravi', role: 'SUPERVISOR', email: `ravi-${tag}@example.invalid`, passwordHash: 'x' } });
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `adm-${tag}@example.invalid`, passwordHash: 'x' } });
  const loc = (name, type, parentId) => prisma.location.create({ data: { orgId, name, type, parentId, qrCode: `CI${tag}${name.replace(/\W/g, '')}`.slice(0, 20) } });
  building = await loc('Main Building', 'BUILDING');
  floor2 = await loc('Floor 2', 'FLOOR', building.id);
  room201 = await loc('Ward 201', 'ROOM', floor2.id);
  lobby = await loc('Lobby', 'LOBBY', building.id); // no floor above it
  // Ravi's own attendance today on an all-day shift: his check-ins last until 23:59 India time.
  const shift = await prisma.workShift.create({ data: { orgId, name: 'All day', startHour: 0, endHour: 23, endMin: 59 } });
  const worker = await prisma.worker.create({ data: { orgId, name: 'Ravi', type: 'SUPERVISOR', linkedUserId: sup.id } });
  const today = new Date(new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10) + 'T00:00:00Z');
  await prisma.attendance.create({ data: { orgId, workerId: worker.id, markedById: sup.id, date: today, shift: 'GENERAL', status: 'PRESENT', workShiftId: shift.id } });

  const sign = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  supToken = sign(sup);
  adminToken = sign(admin);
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
});

test('setting off (the default for hospitals from before): not asked, check-in refused', { skip }, async () => {
  const mine = await call('GET', '/api/floor-check-ins/mine');
  assert.equal(mine.statusCode, 200, mine.body);
  assert.equal(mine.json().rules.required, false);
  const res = await call('POST', '/api/floor-check-ins', { locationId: floor2.id });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().code, 'CHECK_IN_OFF');
});

test('setting on: the floor poster checks in until the end of the work shift', { skip }, async () => {
  await setSetting('supervisor.floorCheckInRequired', true);
  const res = await call('POST', '/api/floor-check-ins', { locationId: floor2.id });
  assert.equal(res.statusCode, 201, res.body);
  const c = res.json().checkIn;
  assert.equal(c.floorName, 'Main Building → Floor 2');
  assert.equal(c.method, 'FLOOR_QR');
  assert.equal(c.supervisorId, sup.id);
  const istEnd = new Date(new Date(c.endsAt).getTime() + 5.5 * 3600000).toISOString().slice(11, 16);
  assert.equal(istEnd, '23:59');

  const mine = (await call('GET', '/api/floor-check-ins/mine')).json();
  assert.equal(mine.rules.required, true);
  assert.deepEqual(mine.checkIns.map((x) => [x.floorName, x.active]), [['Main Building → Floor 2', true]]);
});

test('a room QR checks in only when the hospital allows it; a place with no floor never needs one', { skip }, async () => {
  let res = await call('POST', '/api/floor-check-ins', { locationId: room201.id });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().code, 'NOT_A_FLOOR');
  await setSetting('supervisor.roomQrChecksIn', true);
  res = await call('POST', '/api/floor-check-ins', { locationId: room201.id });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().checkIn.locationId, floor2.id);
  assert.equal(res.json().checkIn.method, 'ROOM_QR');
  res = await call('POST', '/api/floor-check-ins', { locationId: lobby.id });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(res.json().code, 'NOT_A_FLOOR');
});

test('the same offline check-in sent twice is saved once; scan times older than 24 h are refused', { skip }, async () => {
  const clientRef = 'ci-' + crypto.randomUUID().slice(0, 12);
  const scannedAt = new Date(Date.now() - 3600000).toISOString();
  const a = await call('POST', '/api/floor-check-ins', { locationId: floor2.id, scannedAt, clientRef });
  const b = await call('POST', '/api/floor-check-ins', { locationId: floor2.id, scannedAt, clientRef });
  assert.equal(a.statusCode, 201, a.body);
  assert.equal(b.statusCode, 200, b.body);
  assert.equal(b.json().checkIn.id, a.json().checkIn.id);
  const old = await call('POST', '/api/floor-check-ins', { locationId: floor2.id, scannedAt: new Date(Date.now() - 25 * 3600000).toISOString() });
  assert.equal(old.statusCode, 400, old.body);
});

test('attendance mode off: not asked even with the setting on', { skip }, async () => {
  await prisma.organization.update({ where: { id: org.id }, data: { attendanceMode: 'off' } });
  try {
    assert.equal((await call('GET', '/api/floor-check-ins/mine')).json().rules.required, false);
    assert.equal((await call('POST', '/api/floor-check-ins', { locationId: floor2.id })).statusCode, 409);
  } finally {
    await prisma.organization.update({ where: { id: org.id }, data: { attendanceMode: 'semi' } });
  }
});

test('admins do not check in as a supervisor (their on-behalf check-in comes later, with a reason)', { skip }, async () => {
  assert.equal((await call('POST', '/api/floor-check-ins', { locationId: floor2.id }, adminToken)).statusCode, 403);
});

test('hospital wall: another hospital\'s supervisor sees none of these check-ins and cannot check in here', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `other-${tag}` } });
  await prisma.orgSetting.create({ data: { orgId: other.id, key: 'supervisor.floorCheckInRequired', value: true } });
  const u = await prisma.user.create({ data: { orgId: other.id, name: 'Other', role: 'SUPERVISOR', email: `o-${tag}@example.invalid`, passwordHash: 'x' } });
  const token = require('jsonwebtoken').sign({ userId: u.id, orgId: other.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const mine = await call('GET', '/api/floor-check-ins/mine', undefined, token);
  assert.equal(mine.statusCode, 200, mine.body);
  assert.deepEqual(mine.json().checkIns, []);
  const res = await call('POST', '/api/floor-check-ins', { locationId: floor2.id }, token);
  assert.equal(res.statusCode, 404, res.body);
  assert.equal(await prisma.floorCheckIn.count({ where: { orgId: other.id } }), 0);
});

test('offline check-in: sent later with the scanned code and how long the phone held it', { skip }, async () => {
  await setSetting('supervisor.floorCheckInRequired', true);
  const clientRef = 'off-' + crypto.randomUUID().slice(0, 12);
  const sent = Date.now();
  const { qrCode } = await prisma.location.findUnique({ where: { id: floor2.id }, select: { qrCode: true } }); // as stored
  const res = await call('POST', '/api/floor-check-ins', { qrCode, scannedAgoMs: 40 * 60000, clientRef });
  assert.equal(res.statusCode, 201, res.body);
  const c = res.json().checkIn;
  assert.equal(c.locationId, floor2.id);
  const scanned = new Date(c.scannedAt).getTime();
  assert.ok(Math.abs(scanned - (sent - 40 * 60000)) < 5000, `scanned about 40 min ago, got ${c.scannedAt}`);
  // Held longer than 24 h: refused by the schema (the phone shows it as not saved).
  const old = await call('POST', '/api/floor-check-ins', { qrCode, scannedAgoMs: 25 * 3600000 });
  assert.equal(old.statusCode, 400, old.body);
  // Neither a place nor a code: refused.
  assert.equal((await call('POST', '/api/floor-check-ins', { scannedAgoMs: 0 })).statusCode, 400);
});

test('hospital wall: a code from another hospital is not found', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8).toUpperCase();
  const other = await prisma.organization.create({ data: { name: 'Other Codes', slug: `codes-${tag.toLowerCase()}` } });
  const otherFloor = await prisma.location.create({ data: { orgId: other.id, name: 'Their Floor', type: 'FLOOR', qrCode: `OF${tag}` } });
  const { qrCode } = await prisma.location.findUnique({ where: { id: otherFloor.id }, select: { qrCode: true } });
  const res = await call('POST', '/api/floor-check-ins', { qrCode });
  assert.equal(res.statusCode, 404, res.body);
  assert.ok(!res.body.includes('Their Floor'));
  assert.equal(await prisma.floorCheckIn.count({ where: { locationId: otherFloor.id } }), 0);
});

test('admin: checks a supervisor in with a required reason (kept in the audit log) and sees the day', { skip }, async () => {
  await setSetting('supervisor.floorCheckInRequired', true);
  const noReason = await call('POST', '/api/floor-check-ins/on-behalf', { supervisorId: sup.id, locationId: floor2.id, reason: ' ' }, adminToken);
  assert.equal(noReason.statusCode, 400, noReason.body);
  const notFloor = await call('POST', '/api/floor-check-ins/on-behalf', { supervisorId: sup.id, locationId: room201.id, reason: 'poster torn' }, adminToken);
  assert.equal(notFloor.statusCode, 400, notFloor.body);
  const bySup = await call('POST', '/api/floor-check-ins/on-behalf', { supervisorId: sup.id, locationId: floor2.id, reason: 'poster torn' });
  assert.equal(bySup.statusCode, 403, 'a supervisor cannot check someone in');

  const res = await call('POST', '/api/floor-check-ins/on-behalf', { supervisorId: sup.id, locationId: floor2.id, reason: 'Floor 2 poster torn' }, adminToken);
  assert.equal(res.statusCode, 201, res.body);
  const c = res.json().checkIn;
  assert.equal(c.method, 'ADMIN');
  assert.equal(c.supervisorId, sup.id);
  assert.equal(c.reason, 'Floor 2 poster torn');
  // Audit rows are written without waiting (lib/audit.js): give it up to 2 s.
  let logged = null;
  for (let i = 0; i < 20 && !logged; i++) {
    logged = await prisma.auditLog.findFirst({ where: { orgId: org.id, action: 'floor_check_in_by_admin', entityId: c.id } });
    if (!logged) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(logged, 'audit row written');
  assert.equal(logged.newValue.reason, 'Floor 2 poster torn');

  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const list = await call('GET', `/api/floor-check-ins?date=${today}`, undefined, adminToken);
  assert.equal(list.statusCode, 200, list.body);
  const mine = list.json().checkIns.find((x) => x.id === c.id);
  assert.equal(mine.supervisorName, 'Ravi');
  assert.equal(mine.byName, 'Admin');
  assert.equal(mine.floorName, 'Main Building → Floor 2');
  assert.equal((await call('GET', `/api/floor-check-ins?date=${today}`)).statusCode, 403, 'supervisors do not see the admin list');
});

test('hospital wall: another hospital\'s admin sees none of these check-ins and cannot check this hospital\'s supervisor in', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const other = await prisma.organization.create({ data: { name: 'Other Admins', slug: `oadm-${tag}` } });
  const a = await prisma.user.create({ data: { orgId: other.id, name: 'Other Admin', role: 'ADMIN', email: `oa-${tag}@example.invalid`, passwordHash: 'x' } });
  const token = require('jsonwebtoken').sign({ userId: a.id, orgId: other.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const list = await call('GET', `/api/floor-check-ins?date=${today}`, undefined, token);
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().checkIns, []);
  const res = await call('POST', '/api/floor-check-ins/on-behalf', { supervisorId: sup.id, locationId: floor2.id, reason: 'wall test' }, token);
  assert.equal(res.statusCode, 404, res.body);
  assert.equal(await prisma.floorCheckIn.count({ where: { orgId: other.id } }), 0);
});

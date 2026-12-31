'use strict';

// BUGS.md N5: a night round done before midnight showed as overdue for most of the next day,
// pushed the room up "Problem Locations", and the room board showed it not cleaned after midnight.
// A round over midnight is one night (roundOccurrence, bug N3): 23:00 and 01:00 both belong to
// the night that began at 20:00 the evening before.
//
//   Night round 20:00-06:00. Night of 16 Sep:
//   Room A cleaned 16 Sep 23:00 (before midnight), Room B cleaned 17 Sep 01:00, Room C not cleaned.
//   Room D (Morning round only) cleaned 16 Sep 10:00: yesterday's day round never counts today.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const RealDate = Date;
const at = (s) => new RealDate(s.replace(' ', 'T') + ':00+05:30');
let now = at('2026-09-17 07:00');
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(now.getTime()); else super(...args); }
  static now() { return now.getTime(); }
}

let prisma, app, token, orgId;
const room = {};
const get = async (url) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
  return res.json();
};
const overdueRooms = async () => (await get('/api/analytics/overdue')).overdue.map((o) => `${o.location.name} ${o.missingShift}`);
const problemRooms = async () => (await get('/api/analytics/problem-locations?days=7')).locations
  .filter((l) => l.overdueShifts > 0).map((l) => l.location.name).sort();
const board = async () => {
  const list = await get('/api/analytics/room-status');
  return Object.fromEntries(list.filter((r) => r.name.startsWith('Room')).map((r) => [r.name, r.status]));
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Night Overdue Hospital', slug: `night-od-${tag}` } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.shiftConfig.createMany({ data: [
    { orgId, shift: 'MORNING', startHour: 8, endHour: 14 },
    { orgId, shift: 'NIGHT', startHour: 20, endHour: 6 }
  ] });
  for (const n of ['A', 'B', 'C', 'D']) {
    room[n] = await prisma.location.create({ data: { orgId, name: `Room ${n}`, type: 'ROOM', qrCode: `NO${tag.toUpperCase()}${n}` } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: room[n].id, frequency: 'ONCE_DAILY', shifts: n === 'D' ? ['MORNING'] : ['NIGHT'] } });
  }
  const clean = (n, shift, when) => prisma.cleaningRecord.create({ data: { orgId, locationId: room[n].id, supervisorId: sup.id, shift, cleanedAt: at(when) } });
  await clean('A', 'NIGHT', '2026-09-16 23:00');
  await clean('B', 'NIGHT', '2026-09-17 01:00');
  await clean('D', 'MORNING', '2026-09-16 10:00');

  global.Date = FixedDate;
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '7d' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('16 Sep 23:30, night running: Room A cleaned, B and C not yet; nothing overdue', { skip }, async () => {
  now = at('2026-09-16 23:30');
  assert.deepEqual(await board(), { 'Room A': 'CLEANED', 'Room B': 'NOT_CLEANED', 'Room C': 'NOT_CLEANED', 'Room D': 'CLEANED' });
  assert.deepEqual(await overdueRooms(), []);
});

test('17 Sep 05:30, same night after midnight: A (23:00) and B (01:00) are cleaned', { skip }, async () => {
  now = at('2026-09-17 05:30');
  assert.deepEqual(await board(), { 'Room A': 'CLEANED', 'Room B': 'CLEANED', 'Room C': 'NOT_CLEANED', 'Room D': 'UPCOMING' });
  assert.deepEqual(await overdueRooms(), []);
});

test('17 Sep 07:00, the night has ended: only Room C is overdue', { skip }, async () => {
  now = at('2026-09-17 07:00');
  assert.deepEqual(await overdueRooms(), ['Room C NIGHT']);
  assert.deepEqual(await problemRooms(), ['Room C']);
});

// The AI assistant's overdue answer (also its problem-locations score and daily summary) reads
// the same rule and must agree with the Overdue page.
test('17 Sep 07:00, AI assistant: only Room C is overdue', { skip }, async () => {
  now = at('2026-09-17 07:00');
  const ai = require('../../src/routes/ai').dataForTests;
  const o = await ai.fetchOverdueData(orgId);
  assert.deepEqual(o.overdue.map((x) => `${x.location} ${x.missingShift}`), ['Room C NIGHT']);
});

// The AI assistant's room status reads the same rule and must agree with the room board.
test('AI assistant room status agrees with the room board, after midnight and when the next night begins', { skip }, async () => {
  const ai = require('../../src/routes/ai').dataForTests;
  for (const t of ['2026-09-17 05:30', '2026-09-17 21:00']) {
    now = at(t);
    const rooms = Object.fromEntries((await ai.fetchRoomStatusData(orgId)).filter((r) => r.name.startsWith('Room')).map((r) => [r.name, r.status]));
    assert.deepEqual(rooms, await board(), t);
  }
});

test('17 Sep 21:00, the next night has begun: last night\'s 01:00 cleaning is not tonight\'s', { skip }, async () => {
  now = at('2026-09-17 21:00');
  assert.deepEqual(await board(), { 'Room A': 'NOT_CLEANED', 'Room B': 'NOT_CLEANED', 'Room C': 'NOT_CLEANED', 'Room D': 'NOT_CLEANED' });
  assert.deepEqual(await problemRooms(), ['Room C', 'Room D'], 'last night missed in C; this morning missed in D');
});

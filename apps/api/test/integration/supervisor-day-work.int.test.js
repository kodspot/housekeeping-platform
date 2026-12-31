'use strict';

// What a supervisor handled in a day, for the admin (owner 2026-12-30). Beside her floors and
// the rooms she recorded (supervisor-day-view.int.test.js): the cleaning records the server
// refused, and the rounds that were due on her floors and ended with no record by anyone.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const DAY = '2026-09-17';
const at = (hhmm, day = DAY) => new Date(Date.parse(`${day}T${hhmm}:00Z`) - 330 * 60000); // India time
let prisma, app, h, other;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const mk = (n, role) => prisma.user.create({ data: { orgId, name: n, role, email: `${n.toLowerCase()}-${tag}@example.invalid`, passwordHash: 'x' } });
  const admin = await mk('Admin', 'ADMIN'), sup = await mk('Meena', 'SUPERVISOR'), sup2 = await mk('Kavita', 'SUPERVISOR');
  await prisma.worker.create({ data: { orgId, name: 'Meena', type: 'SUPERVISOR', linkedUserId: sup.id } });
  const place = (n, type, parentId) => prisma.location.create({ data: { orgId, name: n, type, parentId: parentId || null, qrCode: `${tag}-${n.replace(/\W/g, '')}` } });
  const floor1 = await place('Floor 1', 'FLOOR'), floor2 = await place('Floor 2', 'FLOOR');
  const rooms = {};
  for (const [n, f] of [['Ward 101', floor1], ['Ward 102', floor1], ['Ward 103', floor1], ['Ward 104', floor1], ['Ward 201', floor2]]) {
    rooms[n] = await place(n, 'ROOM', f.id);
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: rooms[n].id, frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] } });
  }
  const date = new Date(DAY + 'T00:00:00Z');
  await prisma.floorCheckIn.create({ data: { orgId, supervisorId: sup.id, locationId: floor1.id, date, scannedAt: at('09:35'), endsAt: at('17:00'), method: 'FLOOR_QR', byUserId: sup.id } });
  const rec = (room, shift, hhmm, by) => prisma.cleaningRecord.create({ data: { orgId, locationId: rooms[room].id, supervisorId: by.id, shift, cleanedAt: at(hhmm) } });
  await rec('Ward 101', 'MORNING', '10:00', sup);
  await rec('Ward 101', 'EVENING', '19:00', sup2);   // done by another supervisor: done is done
  await rec('Ward 102', 'MORNING', '10:20', sup);    // its evening round was missed
  // Ward 103: nothing recorded; empty (no patient) from early morning until noon, so only its evening round was due.
  await prisma.roomVacancy.create({ data: { orgId, locationId: rooms['Ward 103'].id, vacantAt: at('05:00'), vacantById: sup.id, photoUrl: '/images/uploads/x/empty.jpg', occupiedAt: at('12:00'), occupiedById: sup.id } });
  // Ward 104: both rounds missed. Ward 201 is on a floor she did not work that day.
  const sign = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, admin, sup, sup2, rooms, floor2, tokens: { admin: sign(admin), sup: sign(sup) } };
}
const report = (token, supId, range = 'from=2026-09-01&to=2026-09-30') =>
  app.inject({ method: 'GET', url: `/api/attendance/report/individual?id=${supId}&type=supervisor&${range}`, headers: { authorization: `Bearer ${token}` } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
  h = await hospital('Supwork');
  other = await hospital('Supworkother');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('rounds due on her floors that ended with no record: listed for the day; vacant rooms, rooms done by anyone and other floors are not', { skip }, async () => {
  const res = await report(h.tokens.admin, h.sup.id);
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const body = res.json();
  const day = body.days.find(d => d.date === DAY);
  assert.deepEqual(day.notDone, [
    { room: 'Ward 102', floor: 'Floor 1', round: 'EVENING' },
    { room: 'Ward 103', floor: 'Floor 1', round: 'EVENING' },
    { room: 'Ward 104', floor: 'Floor 1', round: 'EVENING' },
    { room: 'Ward 104', floor: 'Floor 1', round: 'MORNING' }
  ]);
  assert.deepEqual(body.supervisorWork, { refused: 0, notDone: 4 });
  assert.ok(body.days.every(d => d.date === DAY || !d.notDone), 'only the day she worked a floor');
  // A floor roster counts as her floor too.
  await prisma.dutyRoster.create({ data: { orgId: h.orgId, date: new Date(DAY + 'T00:00:00Z'), shift: 'GENERAL', locationId: h.floor2.id, supervisorId: h.sup.id } });
  const more = (await report(h.tokens.admin, h.sup.id)).json().days.find(d => d.date === DAY).notDone;
  assert.deepEqual(more.filter(r => r.floor === 'Floor 2'), [{ room: 'Ward 201', floor: 'Floor 2', round: 'EVENING' }, { room: 'Ward 201', floor: 'Floor 2', round: 'MORNING' }]);
  // Another supervisor who worked no floor has none; a worker's report has no such field.
  const kavita = (await report(h.tokens.admin, h.sup2.id)).json();
  assert.deepEqual([kavita.supervisorWork, kavita.days.some(d => d.notDone)], [{ refused: 0, notDone: 0 }, false]);
});

test('a refused cleaning record is kept and shown on her day: which room, which round, why and when she pressed', { skip }, async () => {
  const note = (actorId, orgId, code, room, hhmm) => prisma.auditLog.create({ data: {
    orgId, actorType: 'supervisor', actorId, action: 'cleaning_record_refused', entityType: 'Location', entityId: h.rooms['Ward 101'].id,
    newValue: { code, locationName: room, shift: 'MORNING', clientRef: null, at: at(hhmm).toISOString() }, createdAt: at('23:30') // sent late at night from a phone that had no network
  } });
  await note(h.sup.id, h.orgId, 'DUPLICATE_CLEANING', 'Ward 101', '10:05');
  await note(h.sup2.id, h.orgId, 'FUTURE_SHIFT', 'Ward 102', '05:00');       // another supervisor's
  await note(other.sup.id, other.orgId, 'DUPLICATE_CLEANING', 'Ward 101', '10:05'); // another hospital's
  const body = (await report(h.tokens.admin, h.sup.id)).json();
  assert.deepEqual(body.days.find(d => d.date === DAY).refused, [{ room: 'Ward 101', round: 'MORNING', code: 'DUPLICATE_CLEANING', at: at('10:05').toISOString() }]);
  assert.equal(body.supervisorWork.refused, 1);
  assert.equal((await report(other.tokens.admin, h.sup.id)).statusCode, 404, 'another hospital cannot open her report');
});

test('the server keeps the refusal itself: a record for a floor she has not checked in on', { skip }, async () => {
  await prisma.orgSetting.create({ data: { orgId: h.orgId, key: 'supervisor.floorCheckInRequired', value: true } });
  const boundary = '----sw' + crypto.randomUUID();
  const field = (k, v) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  const res = await app.inject({
    method: 'POST', url: '/api/cleaning-records',
    payload: field('locationId', h.rooms['Ward 201'].id) + field('shift', 'GENERAL') + field('clientRef', crypto.randomUUID()) + `--${boundary}--\r\n`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${h.tokens.sup}` }
  });
  assert.deepEqual([res.statusCode, res.json().code], [409, 'CHECK_IN_REQUIRED'], res.body);
  await new Promise(r => setTimeout(r, 300)); // the history row is written after the answer
  const rows = await prisma.auditLog.findMany({ where: { orgId: h.orgId, actorId: h.sup.id, action: 'cleaning_record_refused', entityId: h.rooms['Ward 201'].id } });
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].newValue.code, rows[0].newValue.locationName, rows[0].newValue.shift, rows[0].newValue.floorName], ['CHECK_IN_REQUIRED', 'Ward 201', 'GENERAL', 'Floor 2']);
  assert.equal(await prisma.cleaningRecord.count({ where: { orgId: h.orgId, locationId: h.rooms['Ward 201'].id } }), 0, 'and nothing was recorded');
});

// ── Independent review, 30 Dec 2026 ──
test('review: a night round is one night: cleaned after midnight it was done; a cleaning before dawn belongs to the night before', { skip }, async () => {
  const day = '2026-09-20';
  const floor3 = await prisma.location.create({ data: { orgId: h.orgId, name: 'Floor 3', type: 'FLOOR', qrCode: 'f3-' + crypto.randomUUID() } });
  const nightRoom = async (n) => {
    const r = await prisma.location.create({ data: { orgId: h.orgId, name: n, type: 'ROOM', parentId: floor3.id, qrCode: n.replace(' ', '') + crypto.randomUUID() } });
    await prisma.cleaningSchedule.create({ data: { orgId: h.orgId, locationId: r.id, frequency: 'TWICE_DAILY', shifts: ['NIGHT'] } });
    return r;
  };
  const icu1 = await nightRoom('ICU 301'), icu2 = await nightRoom('ICU 302');
  await prisma.dutyRoster.create({ data: { orgId: h.orgId, date: new Date(day + 'T00:00:00Z'), shift: 'GENERAL', locationId: floor3.id, supervisorId: h.sup.id } });
  const rec = (room, hhmm, d) => prisma.cleaningRecord.create({ data: { orgId: h.orgId, locationId: room.id, supervisorId: h.sup.id, shift: 'NIGHT', cleanedAt: at(hhmm, d) } });
  await rec(icu1, '01:30', '2026-09-21'); // the night that began on the 20th, cleaned after midnight
  await rec(icu2, '01:30', day);          // the night that began on the 19th: not the 20th's round
  const d = (await report(h.tokens.admin, h.sup.id)).json().days.find(x => x.date === day);
  assert.deepEqual(d.notDone, [{ room: 'ICU 302', floor: 'Floor 3', round: 'NIGHT' }]);
});

test('review: a refused record that reached the server after the period ended is still on the day she pressed, once', { skip }, async () => {
  await prisma.auditLog.create({ data: {
    orgId: h.orgId, actorType: 'supervisor', actorId: h.sup.id, action: 'cleaning_record_refused', entityType: 'Location', entityId: h.rooms['Ward 102'].id,
    newValue: { code: 'DUPLICATE_CLEANING', locationName: 'Ward 102', shift: 'EVENING', clientRef: null, at: at('23:50', '2026-09-30').toISOString() },
    createdAt: at('00:20', '2026-10-01') // the phone found its network after midnight
  } });
  const sep = (await report(h.tokens.admin, h.sup.id)).json();
  assert.deepEqual(sep.days.find(d => d.date === '2026-09-30').refused.map(r => [r.room, r.round]), [['Ward 102', 'EVENING']]);
  const oct = (await report(h.tokens.admin, h.sup.id, 'from=2026-10-01&to=2026-10-31')).json();
  assert.equal(oct.supervisorWork.refused, 0, 'not counted again in October');
});

test('review: only a known round is kept with a refusal', { skip }, async () => {
  const boundary = '----sw' + crypto.randomUUID();
  const field = (k, v) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  const res = await app.inject({
    method: 'POST', url: '/api/cleaning-records',
    payload: field('locationId', h.rooms['Ward 201'].id) + field('shift', '<b>NOON</b>') + field('clientRef', crypto.randomUUID()) + `--${boundary}--\r\n`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${h.tokens.sup}` }
  });
  assert.equal(res.json().code, 'CHECK_IN_REQUIRED', res.body);
  await new Promise(r => setTimeout(r, 300)); // the history row is written after the answer
  const rows = await prisma.auditLog.findMany({ where: { orgId: h.orgId, actorId: h.sup.id, action: 'cleaning_record_refused', entityId: h.rooms['Ward 201'].id }, orderBy: { createdAt: 'desc' } });
  assert.deepEqual([rows.length, rows[0].newValue.shift], [2, null]);
});

test('review: a round still running or still to come is not "not done"', { skip }, async () => {
  const { roomsDueNotDone } = require('../../src/services/rounds-due');
  const floor1 = await prisma.location.findFirst({ where: { orgId: h.orgId, name: 'Floor 1' } });
  const places = new Map([[DAY, new Set([floor1.id])]]);
  assert.equal((await roomsDueNotDone(h.orgId, places, at('10:00'))).size, 0, 'the morning round is running, the evening round has not begun');
  assert.deepEqual((await roomsDueNotDone(h.orgId, places, at('15:00'))).get(DAY), [{ room: 'Ward 104', floor: 'Floor 1', round: 'MORNING' }], 'the morning round has ended');
});

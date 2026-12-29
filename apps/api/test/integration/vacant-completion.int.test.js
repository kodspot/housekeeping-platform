'use strict';

// Vacant rooms in the cleaning sums (owner rules 2026-12-23), on every screen that shows a
// completion figure. This is the worked example agreed with the owner:
//
//   10 patient rooms, two rounds (Morning 9-13, Afternoon 13-17), looked at 14:00 on 17 Sep.
//   Morning (ended):     7 cleaned, 2 vacant (Rooms 09, 10 empty at 9:00), 1 missed (Room 08).
//   Afternoon (running): 3 cleaned, 2 vacant (Rooms 05, 09 empty at 13:00), 5 not done yet.
//   Room 05: patient left 11:00, cleaned 11:20, marked empty 11:30 -> morning counts once, as cleaned.
//   Room 10: empty since yesterday, patient admitted 12:55 -> morning vacant, afternoon required.
//   Completion = 10 cleaned / (20 - 4 vacant) = 63%.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

// Fixed clock: 17 Sep 2026 14:00 India time.
const FIXED_NOW = Date.parse('2026-09-17T14:00:00+05:30');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}
const ist = (day, hhmm) => new RealDate(`2026-09-${day}T${hhmm}:00+05:30`);
const TODAY = '2026-09-17';

let prisma, app, orgId, token, sup;
const room = {}; // 1..10 -> Location
const vacancy = {}; // room number -> RoomVacancy

const get = async (url) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
  return res.json();
};
const post = (url, payload) => app.inject({ method: 'POST', url, payload, headers: { authorization: `Bearer ${token}` } });
const named = (list, n) => list.find((x) => (x.name || (x.location && x.location.name)) === room[n].name);
const clean = (n, shift, at) => prisma.cleaningRecord.create({ data: { orgId, locationId: room[n].id, supervisorId: sup.id, shift, cleanedAt: at } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Vacant Sums Hospital', slug: `vacsum-${tag}`, nabhEnabled: true } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.shiftConfig.createMany({ data: [
    { orgId, shift: 'MORNING', startHour: 9, endHour: 13 },
    { orgId, shift: 'AFTERNOON', startHour: 13, endHour: 17 }
  ] });
  const TAG = tag.toUpperCase();
  const floor = await prisma.location.create({ data: { orgId, name: 'Floor 1', type: 'FLOOR', qrCode: `VS${TAG}F` } });
  for (let n = 1; n <= 10; n++) {
    room[n] = await prisma.location.create({ data: { orgId, name: `Room ${String(n).padStart(2, '0')}`, type: 'ROOM', parentId: floor.id, qrCode: `VS${TAG}${n}` } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: room[n].id, frequency: 'TWICE_DAILY', shifts: ['MORNING', 'AFTERNOON'] } });
  }
  // Morning: Rooms 01-07 cleaned (Room 05 at 11:20, after its patient left); Room 08 never.
  for (const n of [1, 2, 3, 4, 6, 7]) await clean(n, 'MORNING', ist(17, '10:00'));
  await clean(5, 'MORNING', ist(17, '11:20'));
  // Afternoon so far: Rooms 01-03.
  for (const n of [1, 2, 3]) await clean(n, 'AFTERNOON', ist(17, '13:30'));
  const vac = (n, vacantAt, occupiedAt) => prisma.roomVacancy.create({
    data: { orgId, locationId: room[n].id, vacantAt, vacantById: sup.id, photoUrl: `/images/uploads/${orgId}/v${n}.webp`, occupiedAt: occupiedAt || null, occupiedById: occupiedAt ? sup.id : null }
  });
  vacancy[5] = await vac(5, ist(17, '11:30'));
  vacancy[9] = await vac(9, ist(16, '15:00'));
  vacancy[10] = await vac(10, ist(16, '15:00'), ist(17, '12:55'));

  global.Date = FixedDate; // the app sees the fixed clock from here on
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('dashboard: 10 cleaned of 16 required, 4 vacant -> 63%', { skip }, async () => {
  const d = await get('/api/analytics/dashboard');
  assert.equal(d.completionRate, 63);
  assert.deepEqual([d.doneRounds, d.requiredRounds, d.vacantRounds], [10, 16, 4]);
  assert.equal(d.vacantRoomsNow, 2, 'Rooms 05 and 09 are empty now');
  assert.deepEqual(d.shiftProgress.MORNING, { required: 8, done: 7, upcoming: 0, vacant: 2 });
  assert.deepEqual(d.shiftProgress.AFTERNOON, { required: 8, done: 3, upcoming: 0, vacant: 2 });
});

// Owner review 29 Dec 2026, issue 4 (BUGS.md Q5): a room that is empty now looked like any other
// room on the board (Room 05: morning cleaned, afternoon vacant -> "Cleaned"). Each room now says
// whether it is vacant now, beside its unchanged cleaning status.
test('room board: a room that is empty now says so (vacantNow, vacantSince); its cleaning status is unchanged', { skip }, async () => {
  const rooms = await get('/api/analytics/room-status');
  const now = (n) => { const r = named(rooms, n); return [r.status, r.vacantNow, r.vacantSince ? new RealDate(r.vacantSince).toISOString() : null]; };
  assert.deepEqual(now(5), ['CLEANED', true, ist(17, '11:30').toISOString()], 'cleaned this morning, empty since 11:30');
  assert.deepEqual(now(9), ['VACANT', true, ist(16, '15:00').toISOString()]);
  assert.deepEqual(now(10), ['NOT_CLEANED', false, null], 'a patient was admitted at 12:55');
  assert.deepEqual(now(1), ['CLEANED', false, null]);
  assert.equal(rooms.filter((r) => r.vacantNow).length, (await get('/api/analytics/dashboard')).vacantRoomsNow, 'the same rooms the dashboard counts');
  // Another day's board is about that day, not about now.
  const yesterday = await get('/api/analytics/room-status?date=2026-09-16');
  assert.ok(yesterday.every((r) => !r.vacantNow));
});

test('overdue list: only the really missed room; a running round is not overdue; vacant rooms are left out', { skip }, async () => {
  const o = await get('/api/analytics/overdue');
  assert.deepEqual(o.overdue.map((x) => [x.location.name, x.missingShift]), [['Room 08', 'MORNING']]);
  assert.deepEqual([o.summary.total, o.summary.vacant], [1, 2]);
  const p = await get('/api/analytics/problem-locations?days=7');
  assert.deepEqual(p.locations.map((x) => [x.location.name, x.overdueShifts]), [['Room 08', 1]]);
});

test('room board: vacant all day, vacant for one round, cleaned once', { skip }, async () => {
  const rooms = await get('/api/analytics/room-status');
  const r9 = named(rooms, 9);
  assert.deepEqual([r9.status, r9.requiredShifts, r9.vacantShifts], ['VACANT', [], ['MORNING', 'AFTERNOON']]);
  const r10 = named(rooms, 10); // admitted 12:55: morning vacant, afternoon required and not done yet
  assert.deepEqual([r10.status, r10.requiredShifts, r10.vacantShifts], ['NOT_CLEANED', ['AFTERNOON'], ['MORNING']]);
  const r5 = named(rooms, 5); // cleaned 11:20, marked empty 11:30: morning is cleaned, afternoon vacant
  assert.deepEqual([r5.status, r5.requiredShifts, r5.completedShifts, r5.vacantShifts], ['CLEANED', ['MORNING'], ['MORNING'], ['AFTERNOON']]);
  assert.equal(named(rooms, 8).status, 'NOT_CLEANED');
  assert.equal(named(rooms, 1).status, 'CLEANED');
  assert.deepEqual(named(rooms, 1).vacantShifts, []);
  // One round only: Room 09 is vacant for it, Room 10 required.
  const afternoon = await get('/api/analytics/room-status?shift=AFTERNOON');
  assert.equal(named(afternoon, 9).status, 'VACANT');
  assert.equal(named(afternoon, 10).status, 'NOT_CLEANED');
});

test('analytics report for the day: 63% overall, vacant shown per round and per room', { skip }, async () => {
  const r = await get(`/api/analytics/report?from=${TODAY}&to=${TODAY}`);
  assert.equal(r.summary.overallCompletionRate, 63);
  assert.deepEqual([r.summary.cleanedRounds, r.summary.expectedRounds, r.summary.vacantRounds], [10, 16, 4]);
  assert.deepEqual([r.shiftCompletion.MORNING.required, r.shiftCompletion.MORNING.done, r.shiftCompletion.MORNING.vacant, r.shiftCompletion.MORNING.rate], [8, 7, 2, 88]);
  assert.deepEqual([r.shiftCompletion.AFTERNOON.required, r.shiftCompletion.AFTERNOON.done, r.shiftCompletion.AFTERNOON.vacant], [8, 3, 2]);
  const b = (n) => { const x = named(r.locationBreakdown, n); return [x.cleaned, x.expected, x.vacant, x.completionRate]; };
  assert.deepEqual(b(9), [0, 0, 2, null], 'no cleaning required: no percentage');
  assert.deepEqual(b(5), [1, 1, 1, 100]);
  assert.deepEqual(b(10), [0, 1, 1, 0]);
  assert.deepEqual(b(1), [2, 2, 0, 100]);
});

test('heatmap and room history: a day with every round vacant is VACANT, not missed', { skip }, async () => {
  const h = await get(`/api/analytics/room-heatmap?from=2026-09-16&to=${TODAY}`);
  const day = (n, date) => named(h.locations, n).days.find((d) => d.date === date);
  assert.deepEqual(day(9, TODAY), { date: TODAY, status: 'VACANT', done: 0, required: 0, vacant: 2 });
  assert.deepEqual(day(10, TODAY), { date: TODAY, status: 'UPCOMING', done: 0, required: 1, vacant: 1 }); // its Afternoon round is still running: not missed (rule R2)
  assert.deepEqual(day(5, TODAY), { date: TODAY, status: 'CLEANED', done: 1, required: 1, vacant: 1 });
  // Yesterday Room 09 was marked empty at 15:00, after both rounds had started: both were required.
  assert.deepEqual(day(9, '2026-09-16'), { date: '2026-09-16', status: 'NOT_CLEANED', done: 0, required: 2 });
  assert.deepEqual(day(1, TODAY), { date: TODAY, status: 'CLEANED', done: 2, required: 2 });

  const hist = await get(`/api/analytics/room/${room[9].id}/history?days=2`);
  assert.deepEqual(hist.vacancies.map((v) => [v.occupiedAt, v.rejectedAt]), [[null, null]], 'vacant 16 Sep 15:00 → still vacant');
  assert.ok(!('vacancies' in (await get(`/api/analytics/room/${room[1].id}/history?days=2`))));
  assert.deepEqual(hist.dailyStatus.map((d) => [d.date, d.status, d.required, d.vacant]), [[TODAY, 'VACANT', 0, 2], ['2026-09-16', 'NOT_CLEANED', 2, undefined]]);
});

test('NABH: the compliance score is unchanged (all scheduled rounds); the vacant-excluded figure is beside it', { skip }, async () => {
  const n = await get(`/api/nabh/preview?from=${TODAY}&to=${TODAY}`);
  const s = n.summary || n.data.summary;
  assert.deepEqual([s.totalRequired, s.totalDone, s.complianceRate], [20, 10, 50]);
  assert.deepEqual([s.vacantRounds, s.rateExcludingVacant], [4, 62.5]);
});

test('PDF report data and the AI assistant give the same counts', { skip }, async () => {
  const pdf = await require('../../src/routes/reports').gatherReportData(orgId, ist(17, '00:00'), new RealDate('2026-09-17T23:59:59.999+05:30'));
  assert.deepEqual([pdf.shiftProgress.req.MORNING, pdf.shiftProgress.done.MORNING, pdf.shiftProgress.vacant.MORNING], [8, 7, 2]);
  assert.deepEqual([pdf.shiftProgress.req.AFTERNOON, pdf.shiftProgress.done.AFTERNOON, pdf.shiftProgress.vacant.AFTERNOON], [8, 3, 2]);
  assert.equal(pdf.overdueToday, 6, 'required − done, as before: 16 − 10');

  const ai = require('../../src/routes/ai').dataForTests;
  const d = await ai.fetchDashboardData(orgId);
  assert.deepEqual([d.completionRate, d.vacantRounds, d.shiftProgress.MORNING, d.shiftProgress.AFTERNOON], [63, 4, { required: 8, done: 7 }, { required: 8, done: 3 }]);
  const o = await ai.fetchOverdueData(orgId);
  assert.deepEqual(o.overdue.map((x) => [x.location, x.missingShift]), [['Room 08', 'MORNING']]);
  const rs = await ai.fetchRoomStatusData(orgId);
  assert.deepEqual([named(rs, 9).status, named(rs, 9).vacantShifts], ['VACANT', ['MORNING', 'AFTERNOON']]);
  assert.deepEqual([named(rs, 5).status, named(rs, 5).requiredShifts], ['CLEANED', ['MORNING']]);
});

test('the NABH PDF and the PDF report are produced with the vacant lines', { skip }, async () => {
  for (const [name, url] of [['nabh', `/api/nabh/report/pdf?from=${TODAY}&to=${TODAY}`], ['report', `/api/reports/full?from=${TODAY}&to=${TODAY}`]]) {
    const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200, `${name}: ${res.body.slice(0, 200)}`);
    assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-', name);
    // To look at them: VACANT_PDF_DIR=<folder> (written there, nowhere else).
    if (process.env.VACANT_PDF_DIR) require('node:fs').writeFileSync(require('node:path').join(process.env.VACANT_PDF_DIR, `vacant-${name}.pdf`), res.rawPayload);
  }
});

test('rejecting a vacancy: its uncleaned rounds are required again (missed once ended), cleaned rounds stay cleaned', { skip }, async () => {
  const res = await post(`/api/room-vacancies/${vacancy[9].id}/reject`, { reason: 'Patient was in the room' });
  assert.equal(res.statusCode, 200, res.body);
  const d = await get('/api/analytics/dashboard');
  assert.deepEqual([d.doneRounds, d.requiredRounds, d.vacantRounds, d.completionRate], [10, 18, 2, 56]);
  const o = await get('/api/analytics/overdue');
  assert.deepEqual(o.overdue.map((x) => [x.location.name, x.missingShift]), [['Room 08', 'MORNING'], ['Room 09', 'MORNING']], 'the ended round is missed; the running one is not overdue');
  assert.equal(named(await get('/api/analytics/room-status'), 9).status, 'NOT_CLEANED');

  // Undo: the vacancy counts again, but it ended when it was rejected (14:00), so nothing else moves.
  assert.equal((await post(`/api/room-vacancies/${vacancy[9].id}/unreject`, {})).statusCode, 200);
  const again = await get('/api/analytics/dashboard');
  assert.deepEqual([again.doneRounds, again.requiredRounds, again.vacantRounds], [10, 16, 4]);
  await post(`/api/room-vacancies/${vacancy[9].id}/reject`, { reason: 'Patient was in the room' });
});

test('a cleaning in a vacant room counts as cleaned, once, and is no longer deducted', { skip }, async () => {
  // Room 05 is empty since 11:30; it is cleaned at 13:45 (allowed while vacant).
  await clean(5, 'AFTERNOON', ist(17, '13:45'));
  const d = await get('/api/analytics/dashboard');
  assert.deepEqual([d.doneRounds, d.requiredRounds, d.vacantRounds], [11, 19, 1]);
  assert.deepEqual(d.shiftProgress.AFTERNOON, { required: 10, done: 4, upcoming: 0, vacant: 0 });
  const r5 = named(await get('/api/analytics/room-status'), 5);
  assert.deepEqual([r5.status, r5.requiredShifts, r5.vacantShifts], ['CLEANED', ['MORNING', 'AFTERNOON'], []]);
});

test('no vacancies left: the answers carry no vacancy fields and the plain numbers', { skip }, async () => {
  await post(`/api/room-vacancies/${vacancy[5].id}/reject`, { reason: 'Test: remove the last vacancies' });
  await post(`/api/room-vacancies/${vacancy[10].id}/reject`, { reason: 'Test: remove the last vacancies' });
  const d = await get('/api/analytics/dashboard');
  assert.equal(d.completionRate, 55); // 11 of 20
  assert.ok(!('vacantRounds' in d) && !('doneRounds' in d));
  assert.deepEqual(d.shiftProgress.MORNING, { required: 10, done: 7, upcoming: 0 });
  assert.ok(!('vacant' in (await get('/api/analytics/overdue')).summary));
  assert.ok(!('vacantShifts' in (await get('/api/analytics/room-status'))[0]));
  const r = await get(`/api/analytics/report?from=${TODAY}&to=${TODAY}`);
  assert.ok(!('vacantRounds' in r.summary) && !('vacant' in r.locationBreakdown[0]) && !('vacant' in r.shiftCompletion.MORNING));
  const s = (await get(`/api/nabh/preview?from=${TODAY}&to=${TODAY}`)).summary;
  assert.ok(!('vacantRounds' in s));
});

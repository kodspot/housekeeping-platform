'use strict';

// The NABH report, made fair and explained (owner, 31 Dec 2026). Seen on the live hospital's screens:
// more cleaning records than rounds done with no word why; students' supervisor accounts nobody uses
// pulling the attendance down; "Active Workers" counting the supervisors, who are shown again beside
// it; a figure that is 100% by construction called "verification"; nothing said about empty rooms
// before the hospital records them, or about a day that is not over. complianceRate is unchanged; the
// report's result is for the rooms in use (his decision of 31 Dec 2026, in place of 23 Dec 2026).
//
// Four places: 101 and 102 (Morning + Afternoon), Corridor (General), 103 (Morning, never cleaned).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

// Fixed clock: Thursday 17 Sep 2026, 14:00 India time.
const FIXED_NOW = Date.parse('2026-09-17T14:00:00+05:30');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}
const at = (day, hhmm) => new RealDate(`2026-09-${String(day).padStart(2, '0')}T${hhmm}:00+05:30`);
const dbDay = (day) => new RealDate(`2026-09-${String(day).padStart(2, '0')}T00:00:00Z`);

let prisma, app, orgId, token, sup, room101;
const report = async (from, to) => {
  const res = await app.inject({ method: 'GET', url: `/api/nabh/preview?from=2026-09-${from}&to=2026-09-${to}`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  return res.json();
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Fair Report Hospital', slug: `fair-${tag}`, nabhEnabled: true, weeklyOffDays: [0] } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.shiftConfig.createMany({ data: [
    { orgId, shift: 'MORNING', startHour: 8, endHour: 11 }, { orgId, shift: 'AFTERNOON', startHour: 11, endHour: 17 },
    { orgId, shift: 'GENERAL', startHour: 8, endHour: 17 }
  ] });
  const place = async (name, type, shifts, createdAt = at(1, '00:00')) => {
    const l = await prisma.location.create({ data: { orgId, name, type, createdAt, qrCode: `FR${tag}${name}`.toUpperCase().replace(/ /g, '') } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: l.id, frequency: 'ONCE_DAILY', shifts } });
    return l;
  };
  room101 = await place('Room 101', 'ROOM', ['MORNING', 'AFTERNOON']);
  const room102 = await place('Room 102', 'ROOM', ['MORNING', 'AFTERNOON']);
  const corridor = await place('Corridor 1', 'CORRIDOR', ['GENERAL']);
  await place('Room 103', 'ROOM', ['MORNING']);
  const clean = (l, shift, when, more = {}) => prisma.cleaningRecord.create({ data: { orgId, locationId: l.id, supervisorId: sup.id, shift, cleanedAt: when, ...more } });
  // 7 to 13 Sep (7 days): 101 both rounds every day, 102 the morning only, the corridor three times a day.
  for (let d = 7; d <= 13; d++) {
    await clean(room101, 'MORNING', at(d, '09:00')); await clean(room101, 'AFTERNOON', at(d, '13:00'));
    await clean(room102, 'MORNING', at(d, '09:30'));
    for (const t of ['08:30', '12:00', '16:00']) await clean(corridor, 'GENERAL', at(d, t));
  }
  await clean(room102, 'GENERAL', at(7, '07:30')); // before any round began: not one of the room's rounds
  await clean(room101, 'MORNING', at(8, '10:00'), { extraReason: 'SPILL' }); // an extra cleaning
  // Two workers and one supervisor are marked; a student supervisor's account is never used.
  const person = (name, type) => prisma.worker.create({ data: { orgId, name, type, createdAt: at(1, '00:00') } });
  const people = [await person('Asha', 'WORKER'), await person('Bala', 'WORKER'), await person('Ravi', 'SUPERVISOR')];
  await person('Student', 'SUPERVISOR');
  for (let d = 7; d <= 17; d++) {
    if (d === 13) continue; // Sunday
    for (const [i, p] of people.entries()) {
      if (d === 17 && i > 0) continue; // today: only one marked so far
      await prisma.attendance.create({ data: { orgId, workerId: p.id, markedById: sup.id, date: dbDay(d), shift: 'GENERAL', status: i === 1 && d === 8 ? 'ABSENT' : 'PRESENT' } });
    }
  }
  global.Date = FixedDate;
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

test('every cleaning record is accounted for: rounds done + cleaned again + outside the schedule', { skip }, async () => {
  const { summary: s, howToRead } = await report('07', '13');
  assert.deepEqual([s.totalRequired, s.totalDone, s.complianceRate], [42, 28, 66.7], 'the score is counted as before');
  assert.deepEqual([s.totalRecords, s.repeatRecords, s.otherRecords], [44, 15, 1], 'the extra cleaning is a round cleaned again');
  assert.equal(s.totalDone + s.repeatRecords + s.otherRecords, s.totalRecords);
  assert.ok(howToRead.some((l) => /44 cleaning records.*28.*15.*1 outside/.test(l)), howToRead.join('\n'));
});

test('a scheduled place nobody cleaned in the whole period is named; not for a period shorter than a week', { skip }, async () => {
  assert.deepEqual((await report('07', '13')).summary.neverCleaned, { count: 1, names: ['Room 103'] });
  assert.equal((await report('07', '08')).summary.neverCleaned, undefined);
  await prisma.location.updateMany({ where: { orgId, name: 'Room 103' }, data: { createdAt: at(9, '10:00') } });
  assert.equal((await report('07', '13')).summary.neverCleaned, undefined, 'a room added in the middle of the period');
  await prisma.location.updateMany({ where: { orgId, name: 'Room 103' }, data: { createdAt: at(1, '00:00') } });
});

test('attendance: accounts with no mark at all are left out and counted; today is not over and is left out', { skip }, async () => {
  const week = (await report('07', '13')).summary;
  assert.equal(week.attendanceRate, 94.4, 'five days of 100% and one of 66.7%, for the three people who are marked');
  assert.equal(week.leftOutPeople, 1);
  const withToday = await report('14', '17');
  assert.equal(withToday.summary.attendanceRate, 100);
  assert.equal(withToday.period.includesToday, true);
  assert.ok(withToday.howToRead.some((l) => /today/.test(l)));
  assert.equal((await report('07', '13')).period.includesToday, undefined);
});

test('a short report: somebody marked the week before and not marked on the day is absent, not left out', { skip }, async () => {
  await prisma.attendance.deleteMany({ where: { orgId, date: dbDay(15), worker: { name: 'Bala' } } });
  const s = (await report('15', '15')).summary;
  assert.deepEqual([s.attendanceRate, s.leftOutPeople], [66.7, 1]);
});

test('cleaning staff are counted without the supervisors shown beside them', { skip }, async () => {
  const s = (await report('07', '13')).summary;
  assert.deepEqual([s.cleaningStaff, s.activeWorkers, s.activeSupervisors], [2, 4, 1]);
});

test('somebody who comes only at times: the days they were marked count, the others are not absences', { skip }, async () => {
  const guest = await prisma.worker.create({ data: { orgId, name: 'Intern', type: 'WORKER', createdAt: at(1, '00:00') } });
  const mark = (d, status) => prisma.attendance.create({ data: { orgId, workerId: guest.id, markedById: sup.id, date: dbDay(d), shift: 'GENERAL', status } });
  await mark(7, 'PRESENT'); await mark(8, 'ABSENT'); // then not seen for the rest of the week
  let s = (await report('07', '12')).summary;
  // 7th 4/4, 8th 2 of 4 (Bala and the intern marked absent), 9th to 12th 3/3.
  assert.deepEqual([s.attendanceRate, s.leftOutPeople], [91.7, 2]);
  await mark(9, 'PRESENT'); // marked 3 days running: from now a day without a mark is an absence
  s = (await report('10', '10')).summary;
  assert.deepEqual([s.attendanceRate, s.leftOutPeople], [75, 1]);
  await prisma.attendance.deleteMany({ where: { workerId: guest.id } });
  await prisma.worker.delete({ where: { id: guest.id } });
});

test('empty rooms not recorded: no percentage for patient rooms, only what is known', { skip }, async () => {
  const r = await report('07', '13');
  // 21 of the 28 rounds done are of rooms 101 and 102; the corridor did 7 of 7. On the days with a
  // cleaning: 101 did 14 of 14, 102 7 of 14 (103 has one round a day and says nothing here).
  assert.deepEqual(r.summary.inUse, { recorded: false, required: null, done: 28, vacant: 0, rate: null,
    areas: { required: 7, done: 7, rate: 100 }, cleanedDays: { required: 28, done: 21, rate: 75 } });
  assert.deepEqual(r.types.map((t) => [t.type, t.inUse.required, t.inUse.done, t.inUse.rate]), [['ROOM', null, 21, null], ['CORRIDOR', 7, 7, 100]]);
  assert.match(r.howToRead[0], /not recorded in this period.*no percentage for patient rooms/);
});

test('empty rooms recorded: the result is for the rooms in use, from the first full day of recording', { skip }, async () => {
  const mark = (loc, from, to) => prisma.roomVacancy.create({ data: { orgId, locationId: loc.id, vacantAt: from, occupiedAt: to, vacantById: sup.id, occupiedById: to ? sup.id : null, photoUrl: `/images/uploads/${orgId}/v.webp` } });
  const room103 = await prisma.location.findFirst({ where: { orgId, name: 'Room 103' } });
  const setting = (value, when) => prisma.orgSetting.upsert({ where: { orgId_key: { orgId, key: 'cleaning.vacantRooms' } }, update: { value, updatedAt: when }, create: { orgId, key: 'cleaning.vacantRooms', value, updatedAt: when } });
  await setting(true, at(9, '10:00'));
  await mark(room103, at(9, '10:30'), null);
  // Counted 10 to 13 Sep: 101 8 of 8, 102 4 of 8, corridor 4 of 4, 103 empty (4 rounds left out).
  const r = await report('07', '13');
  assert.deepEqual(r.summary.inUse, { recorded: true, from: '2026-09-10', to: '2026-09-13', days: 4, required: 20, done: 16, vacant: 4, rate: 80 });
  assert.deepEqual([r.summary.totalRequired, r.summary.totalDone, r.summary.complianceRate], [42, 28, 66.7], 'of all scheduled rounds: as before');
  assert.match(r.howToRead[0], /covers 4 days, 10 Sept? 2026 to 13 Sept? 2026/);
  assert.equal((await report('07', '25')).summary.inUse.to, '2026-09-17', 'days to come are not recorded days');
  assert.equal((await report('07', '09')).summary.inUse.recorded, false, 'the days before are never guessed');
  // Switched off in the evening of the 12th: the last full day is the 11th.
  await setting(false, at(12, '18:00'));
  const off = (await report('07', '13')).summary.inUse;
  assert.deepEqual([off.from, off.to, off.required, off.done], ['2026-09-10', '2026-09-11', 10, 8]);
  // A hospital that has the setting on and marked nothing: every room is in use.
  await prisma.roomVacancy.deleteMany({ where: { orgId } });
  await setting(true, at(1, '00:00'));
  const all = (await report('07', '13')).summary;
  assert.deepEqual([all.inUse.rate, all.inUse.required], [all.complianceRate, all.totalRequired]);
});

test('empty rooms: switched off and on again, the days between are not recorded days', { skip }, async () => {
  await prisma.orgSetting.deleteMany({ where: { orgId } });
  const change = (value, when) => prisma.auditLog.create({ data: { orgId, actorType: 'admin', action: 'setting_changed', entityType: 'OrgSetting', entityId: 'cleaning.vacantRooms', oldValue: { value: !value }, newValue: { value }, createdAt: when } });
  await change(true, at(6, '10:00')); await change(false, at(9, '10:00')); await change(true, at(11, '10:00'));
  const { inUse } = (await report('07', '13')).summary;
  assert.deepEqual([inUse.from, inUse.to, inUse.days], ['2026-09-07', '2026-09-13', 4], '7, 8, 12 and 13 Sep');
  await prisma.auditLog.deleteMany({ where: { orgId, entityId: 'cleaning.vacantRooms' } });
});

test('a patient room cleaned once a week gets no percentage either; a place misses nothing before it was added', { skip }, async () => {
  const add = async (name, type, frequency, day) => {
    const l = await prisma.location.create({ data: { orgId, name, type, createdAt: at(day, '10:00'), qrCode: `FR${crypto.randomUUID().slice(0, 8)}`.toUpperCase() } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: l.id, frequency, shifts: ['GENERAL'] } });
    return l;
  };
  const added = [await add('Store Room', 'WARD', 'WEEKLY', 1), await add('Corridor 2', 'CORRIDOR', 'ONCE_DAILY', 11)];
  const r = await report('07', '13');
  // Corridor 1: 7 of 7. Corridor 2, added on the 11th and never cleaned: the 12th and 13th.
  assert.deepEqual(r.summary.inUse.areas, { required: 9, done: 7, rate: 77.8 });
  assert.equal(r.types.find((t) => t.type === 'WARD').inUse.rate, null);
  await prisma.location.deleteMany({ where: { id: { in: added.map((l) => l.id) } } });
});

test('the PDF is made with the explanations, with and without recorded empty rooms', { skip }, async () => {
  await prisma.orgSetting.create({ data: { orgId, key: 'cleaning.vacantRooms', value: true, updatedAt: at(9, '10:00') } });
  for (const name of ['recorded', 'not-recorded']) {
    const res = await app.inject({ method: 'GET', url: '/api/nabh/report/pdf?from=2026-09-07&to=2026-09-17', headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
    if (process.env.VACANT_PDF_DIR) require('node:fs').writeFileSync(require('node:path').join(process.env.VACANT_PDF_DIR, `nabh-${name}.pdf`), res.rawPayload); // to look at it
    await prisma.orgSetting.deleteMany({ where: { orgId } });
  }
});

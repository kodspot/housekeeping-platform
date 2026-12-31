'use strict';

// The NABH report, made fair and explained (owner, 31 Dec 2026). Seen on the live hospital's screens:
// more cleaning records than rounds done with no word why; students' supervisor accounts nobody uses
// pulling the attendance down; "Active Workers" counting the supervisors, who are shown again beside
// it; a figure that is 100% by construction called "verification"; nothing said about empty rooms
// before the hospital records them, or about a day that is not over. The score itself is unchanged.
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
  assert.equal(week.neverMarkedPeople, 1);
  const withToday = await report('14', '17');
  assert.equal(withToday.summary.attendanceRate, 100);
  assert.equal(withToday.period.includesToday, true);
  assert.ok(withToday.howToRead.some((l) => /today/.test(l)));
  assert.equal((await report('07', '13')).period.includesToday, undefined);
});

test('a short report: somebody marked the week before and not marked on the day is absent, not left out', { skip }, async () => {
  await prisma.attendance.deleteMany({ where: { orgId, date: dbDay(15), worker: { name: 'Bala' } } });
  const s = (await report('15', '15')).summary;
  assert.deepEqual([s.attendanceRate, s.neverMarkedPeople], [66.7, 1]);
});

test('cleaning staff are counted without the supervisors shown beside them', { skip }, async () => {
  const s = (await report('07', '13')).summary;
  assert.deepEqual([s.cleaningStaff, s.activeWorkers, s.activeSupervisors], [2, 4, 1]);
});

test('empty rooms: the report says from which day they are recorded, and never guesses about the days before', { skip }, async () => {
  const says = async (from, to) => (await report(from, to)).howToRead.find((l) => /empty/.test(l));
  assert.match(await says('07', '13'), /No room is recorded as empty/);
  await prisma.roomVacancy.create({ data: { orgId, locationId: room101.id, vacantAt: at(10, '10:00'), occupiedAt: at(10, '18:00'), vacantById: sup.id, occupiedById: sup.id, photoUrl: `/images/uploads/${orgId}/v.webp` } });
  assert.match(await says('07', '13'), /recorded in the app from 10 Sept? 2026\. Before that day/);
  assert.match(await says('07', '09'), /No room is recorded as empty/, 'a period that ended before the first one');
  assert.match(await says('11', '16'), /No room is recorded as empty/, 'a later period without one: no figure beside the score is promised');
  assert.doesNotMatch(await says('10', '16'), /Before that day/);
});

test('the PDF is made with the explanations', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/nabh/report/pdf?from=2026-09-07&to=2026-09-17', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
  if (process.env.VACANT_PDF_DIR) require('node:fs').writeFileSync(require('node:path').join(process.env.VACANT_PDF_DIR, 'nabh-honest.pdf'), res.rawPayload); // to look at it
});

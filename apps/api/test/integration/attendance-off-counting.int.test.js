'use strict';

// "Weekly offs and holidays are counted" (owner decisions 2026-12-30): the monthly report, its
// CSV and the individual report, through the API, for a hospital with fixed weekly off days and
// one with flexible offs (the live hospital's way: it works every day, each person takes as
// many offs as the month has Sundays, on any day). The people and their expected numbers are
// in test/month-examples.js; the old counting of the same people is pinned in
// attendance-month-examples.int.test.js.
// Also: a change of the setting starts with the month it is made in, so earlier months keep
// their numbers.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { PEOPLE, OCT_HOLIDAYS, FIXED, FLEXIBLE, CLASSIC, row } = require('../month-examples');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const KEY = 'attendance.offCounting';
const day = (month, n) => new Date(Date.UTC(2026, month - 1, n));
let prisma, app, fixed, flexible, switched;

// A hospital with the example people. `setting` rows: [key, value] pairs saved for it.
async function hospital(name, setting) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${tag}`, weeklyOffDays: [0] } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  for (const [key, value] of setting) await prisma.orgSetting.create({ data: { orgId, key, value, updatedById: admin.id } });
  await prisma.holiday.createMany({ data: Object.entries(OCT_HOLIDAYS).map(([n, type]) => ({ orgId, date: day(10, Number(n)), name: 'Holiday ' + n, type })) });
  const ids = {};
  for (const [i, [name2, p]] of Object.entries(PEOPLE).entries()) {
    const w = await prisma.worker.create({ data: { orgId, name: name2, employeeId: `E-${i + 1}`, dateOfJoin: new Date(p.join + 'T00:00:00Z') } });
    ids[name2] = w.id;
    const mark = (n, status) => ({ orgId, workerId: w.id, markedById: admin.id, date: day(p.month, n), shift: 'GENERAL', status, halfDayType: status === 'HALF_DAY' ? 'FIRST_HALF' : null, source: 'supervisor' });
    const rows = p.present.map(n => mark(n, 'PRESENT'));
    for (const [status, days] of Object.entries(p.other)) for (const n of days) rows.push(mark(n, status));
    await prisma.attendance.createMany({ data: rows });
  }
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, admin, token, ids };
}

const get = (h, url) => app.inject({ method: 'GET', url: '/api/attendance/' + url, headers: { authorization: `Bearer ${h.token}` } });
const RANGE = { 9: 'from=2026-09-01&to=2026-09-30', 10: 'from=2026-10-01&to=2026-10-31' };
async function screen(h, month) {
  const res = await get(h, 'report?' + RANGE[month]);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  return Object.fromEntries(res.json().workers.map(w => [w.worker.name, w]));
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  fixed = await hospital('Offs fixed', [[KEY, 'FIXED']]);
  flexible = await hospital('Offs flexible', [[KEY, 'FLEXIBLE']]);
  // Switched from the old counting to flexible offs in October 2026.
  switched = await hospital('Offs switched', [[KEY, 'FLEXIBLE'], [KEY + '.months', [{ from: null, value: 'CLASSIC' }, { from: '2026-10', value: 'FLEXIBLE' }]]]);
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('fixed weekly off days: the monthly report of both months', { skip }, async () => {
  const sep = await screen(fixed, 9), oct = await screen(fixed, 10);
  for (const [name, want] of Object.entries(FIXED)) assert.deepEqual(row((PEOPLE[name].month === 9 ? sep : oct)[name]), want, name);
});

test('flexible offs: the monthly report of both months', { skip }, async () => {
  const sep = await screen(flexible, 9), oct = await screen(flexible, 10);
  for (const [name, want] of Object.entries(FLEXIBLE)) assert.deepEqual(row((PEOPLE[name].month === 9 ? sep : oct)[name]), want, name);
  // Ravi: 26 worked + his 4 offs = 30 payable, and no absence.
  assert.deepEqual([sep.Ravi.present, sep.Ravi.sundays, sep.Ravi.absent, sep.Ravi.payableDays, sep.Ravi.workingDays], [26, 4, 0, 30, 26]);
});

test('the CSV and the individual report give the same numbers as the screen', { skip }, async () => {
  for (const h of [fixed, flexible]) {
    for (const month of [9, 10]) {
      const byName = await screen(h, month);
      const [header, ...lines] = (await get(h, 'report/csv?' + RANGE[month])).body.split('\n');
      const cols = header.split(',');
      for (const line of lines) {
        const v = line.split(','), r = Object.fromEntries(cols.map((c, i) => [c, v[i]])), s = byName[r['Worker Name']];
        assert.deepEqual(
          [r.Present, r.Absent, r.Leave, r['Half Day'], r['Payable Days'], r['Sundays+Holidays'], r['Offs Allowed'], r['Offs Taken'], r['Off Days Worked'], r['Holidays Worked']],
          [s.present, s.absent, s.leave, s.halfDay, s.payableDays, s.sundays + s.paidHolidays, s.offsAllowed, s.offsTaken, s.offDaysWorked, s.holidaysWorked].map(String),
          r['Worker Name']
        );
      }
    }
  }
  for (const [h, name, month, want] of [[flexible, 'Ravi', 9, FLEXIBLE.Ravi], [flexible, 'Hitesh', 10, FLEXIBLE.Hitesh], [fixed, 'Harsh', 10, FIXED.Harsh], [flexible, 'Leela', 9, FLEXIBLE.Leela]]) {
    const res = await get(h, `report/individual?id=${h.ids[name]}&type=worker&${RANGE[month]}`);
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    assert.deepEqual(row(res.json().summary), want, name + ' (individual report)');
  }
});

test('a hospital that switched in October: September keeps the old counting, October is flexible', { skip }, async () => {
  const sep = await screen(switched, 9), oct = await screen(switched, 10);
  const old = (w) => [w.present, w.absent, w.autoAbsent, w.leave, w.halfDay, w.payableDays, w.attendancePercent];
  for (const name of ['Ravi', 'Nina', 'Leela', 'Sunita']) assert.deepEqual(old(sep[name]), CLASSIC[name], name + ' in September');
  for (const name of ['Hari', 'Hitesh', 'Harsh']) assert.deepEqual(row(oct[name]), FLEXIBLE[name], name + ' in October');
  // Both months in one report: each month by its own counting.
  const both = await get(switched, 'report?from=2026-09-01&to=2026-10-31');
  const ravi = both.json().workers.find(w => w.worker.name === 'Ravi');
  assert.equal(ravi.payableDays, 30 + 5.5, 'September as before; October, where he did not work: 3 offs, 2 holidays and the half-day holiday');
});

test('changing the setting keeps the months before the change', { skip }, async () => {
  const { changeSetting } = require('../../src/services/settings');
  const h = await hospital('Offs change', []);
  const before = await screen(h, 9);
  await changeSetting({ orgId: h.orgId, key: KEY, value: 'FLEXIBLE', actor: { id: h.admin.id, role: 'ADMIN' }, ctx: {} });
  const thisMonth = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 7);
  const months = await prisma.orgSetting.findUnique({ where: { orgId_key: { orgId: h.orgId, key: KEY + '.months' } } });
  assert.deepEqual(months.value, [{ from: null, value: 'CLASSIC' }, { from: thisMonth, value: 'FLEXIBLE' }]);
  assert.deepEqual(await screen(h, 9), before, 'September 2026 is unchanged');
  // Changed again in the same month: that month takes the last choice, earlier months still keep theirs.
  await changeSetting({ orgId: h.orgId, key: KEY, value: 'FIXED', actor: { id: h.admin.id, role: 'ADMIN' }, ctx: {} });
  assert.deepEqual((await prisma.orgSetting.findUnique({ where: { orgId_key: { orgId: h.orgId, key: KEY + '.months' } } })).value, [{ from: null, value: 'CLASSIC' }, { from: thisMonth, value: 'FIXED' }]);
  assert.deepEqual(await screen(h, 9), before);
});

test('day by day, flexible offs read "Off" on the admin\'s daily list; a fixed hospital\'s weekday read Absent', { skip }, async () => {
  const dayOf = async (h, date, name) => {
    const res = await app.inject({ method: 'GET', url: '/api/attendance?date=' + date, headers: { authorization: `Bearer ${h.token}` } });
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    const body = res.json();
    const r = body.records.find(x => x.worker && x.worker.id === h.ids[name]);
    return { row: [r.status, r.effectiveStatus, !!r.isAutoAbsent, !!r.isOff, r.offNumber || null, r.offsAllowed || null], summary: body.summary };
  };
  // Ravi's first weekday off: his off number 1 of 4.
  assert.deepEqual((await dayOf(flexible, '2026-09-02', 'Ravi')).row, [null, null, false, true, 1, 4]);
  // Kiran was marked Absent that day: the mark stays, and it counts as his off.
  assert.deepEqual((await dayOf(flexible, '2026-09-02', 'Kiran')).row, ['ABSENT', 'ABSENT', false, true, 1, 4]);
  // Mohan's 5th day not worked (the 23rd): his 4 offs are used, so it is an absence.
  assert.deepEqual((await dayOf(flexible, '2026-09-23', 'Mohan')).row, [null, 'ABSENT', true, false, null, null]);
  // A holiday is neither an off nor an absence.
  assert.deepEqual((await dayOf(flexible, '2026-10-20', 'Hari')).row, [null, null, false, false, null, null]);
  // The summary of the 2nd: the offs are not counted as absences.
  const second = (await dayOf(flexible, '2026-09-02', 'Ravi')).summary;
  assert.equal(second.effectiveAbsent, 0);
  assert.ok(second.off >= 4, 'Ravi, Asha, Mohan and Kiran did not work that day: their offs');
  // The fixed hospital: the same day is an absence, as before.
  assert.deepEqual((await dayOf(fixed, '2026-09-02', 'Ravi')).row, [null, 'ABSENT', true, false, null, null]);
});

test('the employee page\'s day list and the shared reading for analytics, NABH and AI agree with the report', { skip }, async () => {
  const res = await get(flexible, `report/individual?id=${flexible.ids.Mohan}&type=worker&${RANGE[9]}`);
  const days = res.json().days.filter(d => d.isOff).map(d => [d.date, d.offNumber, d.status]).sort();
  assert.deepEqual(days, [['2026-09-02', 1, null], ['2026-09-03', 2, null], ['2026-09-09', 3, null], ['2026-09-16', 4, null]]);
  assert.deepEqual(res.json().days.filter(d => d.isAutoAbsent).map(d => d.date).sort(), ['2026-09-23', '2026-09-24']);

  const { getEffectiveAttendance } = require('../../src/services/attendance-calendar');
  const flex = await getEffectiveAttendance(flexible.orgId, '2026-09-01', '2026-09-30');
  const fix = await getEffectiveAttendance(fixed.orgId, '2026-09-01', '2026-09-30');
  const absent = (r, h, name) => r.byWorker.get(h.ids[name]).absent;
  assert.deepEqual([absent(flex, flexible, 'Ravi'), absent(flex, flexible, 'Mohan'), absent(flex, flexible, 'Kiran'), absent(flex, flexible, 'Sunita')], [0, 2, 0, 0]);
  assert.equal(flex.byWorker.get(flexible.ids.Ravi).present, 26, 'Sundays worked count as worked days');
  assert.deepEqual([absent(fix, fixed, 'Ravi'), absent(fix, fixed, 'Sunita')], [4, 0]);
});

// Review finding (30 Dec): a view of part of a month judged the offs on the days it showed, so
// the same day read Off on the daily list and Absent in a week's view. Offs are per whole month.
test('a week\'s view reads each day as the daily list does: offs are judged on the whole month', { skip }, async () => {
  const week = 'from=2026-09-21&to=2026-09-26'; // Monday to Saturday: no Sunday in the period
  const daysOf = async (name) => {
    const res = await get(flexible, `report/individual?id=${flexible.ids[name]}&type=worker&${week}`);
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    return Object.fromEntries(res.json().days.map(d => [d.date, d.isOff ? 'off ' + d.offNumber : d.isAutoAbsent ? 'absent' : d.status]));
  };
  // Ravi's 4th off of September is the 23rd; Mohan used his 4 offs before the 23rd.
  assert.equal((await daysOf('Ravi'))['2026-09-23'], 'off 4');
  const mohan = await daysOf('Mohan');
  assert.deepEqual([mohan['2026-09-23'], mohan['2026-09-24']], ['absent', 'absent']);

  const { getEffectiveAttendance } = require('../../src/services/attendance-calendar');
  const eff = await getEffectiveAttendance(flexible.orgId, '2026-09-21', '2026-09-26');
  assert.deepEqual([eff.byWorker.get(flexible.ids.Ravi).absent, eff.byWorker.get(flexible.ids.Mohan).absent], [0, 2]);
});

// Review findings (30 Dec): the individual report of a hospital that keeps the old counting
// must give its old numbers in two edge cases too.
test('old counting, individual report: a supervisor with no staff record has no absences; open days are counted as before', { skip }, async () => {
  const h = await hospital('Offs classic', []);
  const sup = await prisma.user.create({ data: { orgId: h.orgId, name: 'Lone Supervisor', role: 'SUPERVISOR', email: `lone-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x' } });
  const res = await get(h, `report/individual?id=${sup.id}&type=supervisor&${RANGE[9]}`);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const s = res.json().summary;
  assert.deepEqual([s.present, s.absent, s.autoAbsent, s.unmarked, s.payableDays], [0, 0, 0, 0, 4], 'nobody to expect: only the 4 Sundays, as before');

  // A deactivated worker, looked at over a period that runs into next week: the days still open
  // are counted as unmarked, as this report always did (no "last seen" bound on them).
  const today = new Date(Date.now() + 5.5 * 3600000);
  const key = (d) => d.toISOString().slice(0, 10);
  const from = key(new Date(today.getTime() - 3 * 86400000)), to = key(new Date(today.getTime() + 6 * 86400000));
  const gone = await prisma.worker.create({ data: { orgId: h.orgId, name: 'Gone', isActive: false, dateOfJoin: new Date('2026-01-01T00:00:00Z') } });
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: gone.id, markedById: h.admin.id, date: new Date(from + 'T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  let open = 0;
  for (let t = new Date(key(today) + 'T00:00:00Z').getTime(); t <= new Date(to + 'T00:00:00Z').getTime(); t += 86400000) if (new Date(t).getUTCDay() !== 0) open++;
  const r2 = await get(h, `report/individual?id=${gone.id}&type=worker&from=${from}&to=${to}`);
  assert.equal(r2.statusCode, 200, r2.body.slice(0, 200));
  assert.deepEqual([r2.json().summary.unmarked, r2.json().summary.autoAbsent], [open, 0]);
});

test('the monthly PDF is produced for a flexible month (its day grid marks the offs)', { skip }, async () => {
  const res = await get(flexible, 'report/pdf?' + RANGE[9]);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.match(res.headers['content-type'], /pdf/);
  assert.ok(res.rawPayload.length > 2000, 'a real document');
});

test('one hospital\'s choice does not reach another, and another hospital sees none of these people', { skip }, async () => {
  const mine = await screen(fixed, 9);
  assert.equal(mine.Ravi.absent, 4, 'the fixed hospital is not counted the flexible way');
  const res = await get(flexible, `report/individual?id=${fixed.ids.Ravi}&type=worker&${RANGE[9]}`);
  assert.equal(res.statusCode, 404);
  const theirs = await screen(flexible, 9);
  assert.ok(Object.values(theirs).every(w => w.worker.id !== fixed.ids[w.worker.name]), 'only its own people');
});

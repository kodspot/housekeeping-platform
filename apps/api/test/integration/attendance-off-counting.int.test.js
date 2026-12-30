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

test('one hospital\'s choice does not reach another, and another hospital sees none of these people', { skip }, async () => {
  const mine = await screen(fixed, 9);
  assert.equal(mine.Ravi.absent, 4, 'the fixed hospital is not counted the flexible way');
  const res = await get(flexible, `report/individual?id=${fixed.ids.Ravi}&type=worker&${RANGE[9]}`);
  assert.equal(res.statusCode, 404);
  const theirs = await screen(flexible, 9);
  assert.ok(Object.values(theirs).every(w => w.worker.id !== fixed.ids[w.worker.name]), 'only its own people');
});

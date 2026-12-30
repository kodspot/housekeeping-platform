'use strict';

// Safety net for the monthly attendance counting (payable days), as it is today.
// Two months of one hospital with Sunday as the weekly off:
//   September 2026 (30 days, 4 Sundays): people who take their offs on any day, as the live
//   hospital does, next to people who simply do not work Sundays.
//   October 2026 (31 days, 4 Sundays): a full holiday (Tue 20), a half-day holiday (Fri 30)
//   and a holiday on a Sunday (25).
// The monthly report, its CSV and the individual report must keep giving these numbers for a
// hospital that keeps today's counting, whatever is added later.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, otherToken;
const ids = {};

const day = (month, n) => new Date(Date.UTC(2026, month - 1, n));
const daysOf = (month, last) => Array.from({ length: last }, (_, i) => i + 1);
const sundays = (month, last) => daysOf(month, last).filter(n => day(month, n).getUTCDay() === 0);
const except = (month, last, offs) => daysOf(month, last).filter(n => !offs.includes(n));

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');

  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Month Examples Hospital', slug: `month-examples-${tag}`, weeklyOffDays: [0] } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  token = jwt.sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  await prisma.holiday.createMany({ data: [
    { orgId: org.id, date: day(10, 20), name: 'Dussehra', type: 'full' },
    { orgId: org.id, date: day(10, 30), name: 'Founders day', type: 'half' },
    { orgId: org.id, date: day(10, 25), name: 'Holiday on a Sunday', type: 'full' }
  ] });

  const SEP = [9, 30], OCT = [10, 31];
  const sepSundays = sundays(...SEP), octSundays = sundays(...OCT);
  // name, month, days marked Present, other marks { STATUS: [days] }, date of joining
  const people = [
    // September: offs on any day (the live hospital's way)
    ['Ravi', SEP, except(...SEP, [2, 9, 16, 23]), {}, '2026-01-01'],                  // 26 worked incl. 4 Sundays, 4 weekdays off
    ['Asha', SEP, except(...SEP, [2, 16]), {}, '2026-01-01'],                         // 28 worked, 2 offs
    ['Mohan', SEP, except(...SEP, [2, 3, 9, 16, 23, 24]), {}, '2026-01-01'],          // 24 worked, 6 days off
    ['Nina', SEP, except(...SEP, [18, 25]).filter(n => n >= 16), {}, '2026-09-16'],   // joined on the 16th, 13 worked, 2 offs
    ['Leela', SEP, except(...SEP, [2, 9, 16, 23]), { LEAVE: [2, 9, 16, 23] }, '2026-01-01'],
    ['Kiran', SEP, except(...SEP, [2, 9, 16, 23]), { ABSENT: [2, 9, 16, 23] }, '2026-01-01'],
    // September: people who do not work Sundays
    ['Sunita', SEP, except(...SEP, sepSundays), {}, '2026-01-01'],                    // every Mon-Sat
    ['Arun', SEP, except(...SEP, [...sepSundays, 10, 11]), {}, '2026-01-01'],         // missed 2 days
    ['Priya', SEP, except(...SEP, sepSundays.slice(1)), {}, '2026-01-01'],            // also worked one Sunday
    ['Neha', SEP, except(...SEP, sepSundays).filter(n => n >= 16), {}, '2026-09-16'], // joined on the 16th, every working day since
    // October: holidays
    ['Hari', OCT, except(...OCT, [...octSundays, 20]), {}, '2026-01-01'],             // off on the holiday, Present on the half-day holiday
    ['Hema', OCT, except(...OCT, [...octSundays, 20, 30]), { HALF_DAY: [30] }, '2026-01-01'],
    ['Hitesh', OCT, except(...OCT, octSundays), {}, '2026-01-01'],                    // worked on the holiday too
    ['Heena', OCT, except(...OCT, [...octSundays, 20]), { LEAVE: [20] }, '2026-01-01'], // Leave marked on the holiday
    ['Harsh', OCT, except(...OCT, octSundays).filter(n => n >= 21), {}, '2026-10-21'], // joined the day after the holiday
    ['Himani', OCT, except(...OCT, [...octSundays, 20, 21]), {}, '2026-01-01']        // off on the holiday, missed the 21st
  ];
  for (const [i, [name, [month], presentDays, other, join]] of people.entries()) {
    const w = await prisma.worker.create({ data: { orgId: org.id, name, employeeId: `E-${i + 1}`, dateOfJoin: new Date(join + 'T00:00:00Z') } });
    ids[name] = w.id;
    const row = (n, status) => ({ orgId: org.id, workerId: w.id, markedById: admin.id, date: day(month, n), shift: 'GENERAL', status, halfDayType: status === 'HALF_DAY' ? 'FIRST_HALF' : null, source: 'supervisor' });
    const rows = presentDays.map(n => row(n, 'PRESENT'));
    for (const [status, days] of Object.entries(other)) for (const n of days) rows.push(row(n, status));
    await prisma.attendance.createMany({ data: rows });
  }

  // Another hospital's admin: must see none of these people.
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `month-examples-other-${tag}` } });
  const otherAdmin = await prisma.user.create({ data: { orgId: other.id, name: 'Other Admin', role: 'ADMIN', email: `other-${tag}@example.invalid`, passwordHash: 'x' } });
  otherToken = jwt.sign({ userId: otherAdmin.id, orgId: other.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });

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

const get = (url, bearer) => app.inject({ method: 'GET', url: '/api/attendance/' + url, headers: { authorization: `Bearer ${bearer || token}` } });
const range = { sep: 'from=2026-09-01&to=2026-09-30', oct: 'from=2026-10-01&to=2026-10-31' };

// [present, absent, of which automatic, leave, half days, payable, attendance %]
async function screen(month, names) {
  const res = await get('report?' + range[month]);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const body = res.json();
  const out = {};
  for (const n of names) {
    const w = body.workers.find(x => x.worker.id === ids[n]);
    assert.ok(w, n + ' missing from the report');
    out[n] = [w.present, w.absent, w.autoAbsent, w.leave, w.halfDay, w.payableDays, w.attendancePercent];
  }
  return { out, calendar: body.calendar };
}

async function csv(month) {
  const res = await get('report/csv?' + range[month]);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const [header, ...lines] = res.body.split('\n');
  const cols = header.split(',');
  return new Map(lines.map(l => { const v = l.split(','); return [v[0], Object.fromEntries(cols.map((c, i) => [c, v[i]]))]; }));
}

test('September: offs taken on any day, and Sundays not worked', { skip }, async () => {
  const { out, calendar } = await screen('sep', ['Ravi', 'Asha', 'Mohan', 'Nina', 'Leela', 'Kiran', 'Sunita', 'Arun', 'Priya', 'Neha']);
  assert.deepEqual([calendar.totalCalendarDays, calendar.sundays, calendar.fullHolidays, calendar.halfHolidays, calendar.totalBusinessDays], [30, 4, 0, 0, 26]);
  assert.deepEqual(out, {
    Ravi: [26, 4, 4, 0, 0, 30, 100],   // the 4 weekday offs show as Absent; each Sunday worked counts as Present and as the Sunday
    Asha: [28, 2, 2, 0, 0, 32, 100],
    Mohan: [24, 6, 6, 0, 0, 28, 92],
    Nina: [13, 2, 2, 0, 0, 17, 50],    // all 4 Sundays are credited, 2 of them before she joined
    Leela: [26, 0, 0, 4, 0, 34, 100],  // offs marked Leave are paid on top of the 4 Sundays
    Kiran: [26, 4, 0, 0, 0, 30, 100],
    Sunita: [26, 0, 0, 0, 0, 30, 100],
    Arun: [24, 2, 2, 0, 0, 28, 92],
    Priya: [27, 0, 0, 0, 0, 31, 100],
    Neha: [13, 0, 0, 0, 0, 17, 50]
  });
});

test('October: a full holiday, a half-day holiday and a holiday on a Sunday', { skip }, async () => {
  const { out, calendar } = await screen('oct', ['Hari', 'Hema', 'Hitesh', 'Heena', 'Harsh', 'Himani']);
  // The holiday on Sunday the 25th is counted once, as the weekly off.
  assert.deepEqual([calendar.totalCalendarDays, calendar.sundays, calendar.fullHolidays, calendar.halfHolidays, calendar.totalBusinessDays], [31, 4, 1, 1, 26]);
  assert.deepEqual(out, {
    Hari: [26, 0, 0, 0, 0, 31.5, 100],   // Present on the half-day holiday: the day and the half holiday are both counted
    Hema: [25, 0, 0, 0, 1, 31, 98],      // Half day on the half-day holiday
    Hitesh: [27, 0, 0, 0, 0, 32.5, 100], // worked on the full holiday: Present and the holiday
    Heena: [26, 0, 0, 1, 0, 32.5, 100],  // Leave on the holiday: the Leave and the holiday
    Harsh: [10, 0, 0, 0, 0, 15.5, 38],   // joined after the holiday: it and every Sunday are still credited
    Himani: [25, 1, 1, 0, 0, 30.5, 96]   // the holiday is not an absence; the 21st is
  });
});

test('the CSV gives the same numbers as the screen, person by person', { skip }, async () => {
  for (const month of ['sep', 'oct']) {
    const rows = await csv(month);
    const body = (await get('report?' + range[month])).json();
    for (const s of body.workers) {
      const row = rows.get(s.worker.name);
      assert.ok(row, `${s.worker.name} missing from the CSV`);
      assert.deepEqual(
        { present: row.Present, absent: row.Absent, leave: row.Leave, half: row['Half Day'], payable: row['Payable Days'], percent: row['Attendance %'] },
        { present: String(s.present), absent: String(s.absent), leave: String(s.leave), half: String(s.halfDay), payable: String(s.payableDays), percent: s.attendancePercent + '%' },
        `${s.worker.name}: CSV differs from the screen`
      );
    }
  }
  assert.deepEqual((await csv('sep')).get('Ravi'), {
    'Worker Name': 'Ravi', 'Employee ID': 'E-1', Type: 'Worker', 'Total Days': '30', 'Working Days': '26',
    'Sundays+Holidays': '4', Present: '26', Absent: '4', Leave: '0', 'Half Day': '0', Unmarked: '0', 'Payable Days': '30', 'Attendance %': '100%',
    // Columns added at the end on 2026-12-30: the 4 Sundays are his 4 off days, all worked.
    'Offs Allowed': '4', 'Offs Taken': '0', 'Off Days Worked': '4', 'Holidays Worked': '0', 'Overtime Minutes': '0', 'Assumed Finishes': '0'
  });
  assert.equal((await csv('oct')).get('Hari')['Sundays+Holidays'], '5');
});

test('the individual report agrees with the monthly report', { skip }, async () => {
  const one = async (name, month) => {
    const res = await get(`report/individual?id=${ids[name]}&type=worker&${range[month]}`);
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    const s = res.json().summary;
    return [s.present, s.absent, s.leave, s.halfDay, s.payableDays, s.attendancePercent, s.weeklyOffDaysWorked];
  };
  assert.deepEqual(await one('Ravi', 'sep'), [26, 4, 0, 0, 30, 100, 4]);
  assert.deepEqual(await one('Nina', 'sep'), [13, 2, 0, 0, 17, 50, 2]);
  assert.deepEqual(await one('Hitesh', 'oct'), [27, 0, 0, 0, 32.5, 100, 0]);
  assert.deepEqual(await one('Hema', 'oct'), [25, 0, 0, 1, 31, 98, 0]);
});

test('the daily screen: an off taken on a weekday reads Absent the next day, a Sunday or holiday not worked does not', { skip }, async () => {
  const dayOf = async (date, name) => {
    const res = await app.inject({ method: 'GET', url: '/api/attendance?date=' + date, headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    const r = res.json().records.find(x => x.worker && x.worker.id === ids[name]);
    return [r.status, r.effectiveStatus, r.isAutoAbsent];
  };
  assert.deepEqual(await dayOf('2026-09-02', 'Ravi'), [null, 'ABSENT', true]);
  assert.deepEqual(await dayOf('2026-09-06', 'Sunita'), [null, null, false]);
  assert.deepEqual(await dayOf('2026-10-20', 'Hari'), [null, null, false]);
});

test('another hospital\'s admin gets none of these people', { skip }, async () => {
  const res = await get('report?' + range.sep, otherToken);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().workers, []);
  const one = await get(`report/individual?id=${ids.Ravi}&type=worker&${range.sep}`, otherToken);
  assert.equal(one.statusCode, 404);
  const text = (await get('report/csv?' + range.sep, otherToken)).body;
  assert.ok(!text.includes('Ravi'), 'another hospital\'s CSV lists Ravi');
});

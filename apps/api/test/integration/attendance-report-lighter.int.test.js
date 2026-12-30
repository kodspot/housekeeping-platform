'use strict';

// M25 (attendance report screen): GET /attendance/report loaded every attendance row of the
// period with all its columns and the worker on each row. A year of a 300-person hospital is
// ~110,000 rows: measured ~345 MB of memory on one request (the server has 400 MB for all
// hospitals). The rows now carry only workerId, date and status; the few people with rows who
// are no longer active are loaded once.
// Scenario: September 1-10 (Sunday the 6th off). Asha works, takes a half day, a leave and an
// absence, and is not marked on the 10th. Ravi worked two days and was deactivated. Meena was
// never marked. The answer must stay exactly as before (numbers worked out by hand below; the
// saved answer test/golden/attendance-report.json stays identical too).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, asha, ravi, meena, otherWorker;
const reportQueries = []; // arguments of the report's attendance query
const day = (d) => new Date(`2026-09-${String(d).padStart(2, '0')}T00:00:00Z`); // @db.Date: UTC midnight of the India date

async function seedHospital(name) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name, slug: `att-rows-${tag}`, weeklyOffDays: [0] } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const mark = (worker, d, status) => prisma.attendance.create({ data: { orgId: org.id, workerId: worker.id, markedById: admin.id, date: day(d), shift: 'GENERAL', status, source: 'admin' } });
  return { org, admin, mark };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));

  const h = await seedHospital('Report Rows Hospital');
  asha = await prisma.worker.create({ data: { orgId: h.org.id, name: 'Asha', employeeId: 'E-1' } });
  ravi = await prisma.worker.create({ data: { orgId: h.org.id, name: 'Ravi', employeeId: 'E-2' } });
  meena = await prisma.worker.create({ data: { orgId: h.org.id, name: 'Meena', employeeId: 'E-3' } });
  for (const d of [1, 2, 3, 4, 5]) await h.mark(asha, d, 'PRESENT');
  await h.mark(asha, 7, 'HALF_DAY');
  await h.mark(asha, 8, 'LEAVE');
  await h.mark(asha, 9, 'ABSENT');
  await h.mark(ravi, 1, 'PRESENT');
  await h.mark(ravi, 2, 'PRESENT');
  await prisma.worker.update({ where: { id: ravi.id }, data: { isActive: false } }); // left after the 2nd

  // Another hospital marking the same days: never part of this report.
  const other = await seedHospital('Other Hospital');
  otherWorker = await prisma.worker.create({ data: { orgId: other.org.id, name: 'Other', employeeId: 'E-1', isActive: false } });
  for (const d of [1, 2, 3]) await other.mark(otherWorker, d, 'PRESENT');

  token = require('jsonwebtoken').sign({ userId: h.admin.id, orgId: h.org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const realFindMany = prisma.attendance.findMany;
  prisma.attendance.findMany = function (args) {
    reportQueries.push(args);
    return realFindMany.call(this, args);
  };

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

const report = (query) => app.inject({ method: 'GET', url: '/api/attendance/report?from=2026-09-01&to=2026-09-10' + (query || ''), headers: { authorization: `Bearer ${token}` } });
const person = (w, isActive) => ({ id: w.id, name: w.name, employeeId: w.employeeId, type: 'WORKER', isActive, dateOfJoin: null });
const calendar = { calendarDays: 10, workingDays: 9, sundays: 1, paidHolidays: 0, halfHolidays: 0 };

const offs = { offsAllowed: 1, offsTaken: 1, offDaysWorked: 0, holidaysWorked: 0 };

test('the attendance report counts every person, the deactivated one included, as before', { skip }, async () => {
  const res = await report();
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const body = res.json();
  assert.deepEqual(body.workers, [
    // 5 present + half day + leave + marked absent; the 10th ended unmarked: absent. (5 + 0.5) / 9 = 61 %.
    // Payable: 5 + 0.5 + 1 leave + 1 Sunday = 7.5.
    // `offs`: fields added on 2026-12-30 (owner: offs and holidays shown for the payment model). The one Sunday was not worked.
    { worker: person(asha, true), present: 5, absent: 2, leave: 1, halfDay: 1, total: 8, ...calendar, autoAbsent: 1, unmarked: 0, attendancePercent: 61, payableDays: 7.5, ...offs },
    // Deactivated: no automatic absence after the last marked day (bug R4). 2 / 9 = 22 %.
    { worker: person(ravi, false), present: 2, absent: 0, leave: 0, halfDay: 0, total: 2, ...calendar, autoAbsent: 0, unmarked: 0, attendancePercent: 22, payableDays: 3, ...offs },
    { worker: person(meena, true), present: 0, absent: 9, leave: 0, halfDay: 0, total: 0, ...calendar, autoAbsent: 9, unmarked: 0, attendancePercent: 0, payableDays: 1, ...offs }
  ]);
  assert.deepEqual(body.summary, {
    totalWorkingDays: 27, present: 7, absent: 11, leave: 1, halfDay: 1, unmarked: 0, autoAbsent: 10,
    payableDaysTotal: 11.5, totalPeople: 3, totalSupervisors: 0, totalWorkers: 3, attendancePercent: 28
  });
});

test('another hospital\'s worker is never shown, even when asked for by id', { skip }, async () => {
  const res = await report('&workerId=' + otherWorker.id);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().workers, []);
});

test('the report reads only workerId, date and status from each attendance row', { skip }, async () => {
  reportQueries.length = 0;
  assert.equal((await report()).statusCode, 200);
  assert.equal(reportQueries.length, 1);
  assert.equal(reportQueries[0].include, undefined);
  assert.deepEqual(Object.keys(reportQueries[0].select || {}).sort(), ['date', 'status', 'workerId']);
});

'use strict';

// R18 (attendance report PDF): GET /attendance/report/pdf loaded every attendance row of the
// period (up to 366 days) with all its columns and the worker on each row, the heavy shape
// PR #165 removed from the report screen (~345 MB for a year of 300 people). The rows now carry
// only workerId, date and status; the few people with rows who are no longer active are loaded
// once, as on the screen.
// Scenario (same as the screen's test): September 1-10 (Sunday the 6th off). Asha works, takes a
// half day, a leave and an absence, and is not marked on the 10th. Ravi worked two days and was
// deactivated. Meena was never marked. The PDF must say exactly what it said before: every text
// it draws is recorded in order and checked against the numbers worked out by hand.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, otherWorker;
const reportQueries = []; // arguments of the PDF's attendance query
let drawn = null; // every text the PDF draws, in order (null: not recording)
const day = (d) => new Date(`2026-09-${String(d).padStart(2, '0')}T00:00:00Z`); // @db.Date: UTC midnight of the India date

async function seedHospital(name) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name, slug: `att-pdf-${tag}`, weeklyOffDays: [0] } });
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

  const h = await seedHospital('PDF Rows Hospital');
  const asha = await prisma.worker.create({ data: { orgId: h.org.id, name: 'Asha', employeeId: 'E-1' } });
  const ravi = await prisma.worker.create({ data: { orgId: h.org.id, name: 'Ravi', employeeId: 'E-2' } });
  await prisma.worker.create({ data: { orgId: h.org.id, name: 'Meena', employeeId: 'E-3' } });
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
  const PDFDocument = require('pdfkit');
  const realText = PDFDocument.prototype.text;
  PDFDocument.prototype.text = function (str, ...rest) {
    if (drawn) drawn.push(String(str));
    return realText.call(this, str, ...rest);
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

async function pdf(query) {
  drawn = [];
  const res = await app.inject({ method: 'GET', url: '/api/attendance/report/pdf?from=2026-09-01&to=2026-09-10' + (query || ''), headers: { authorization: `Bearer ${token}` } });
  const texts = drawn;
  drawn = null;
  return { res, texts };
}
// The summary table row of one person: #, name, emp id, type, present, absent, leave, half, unmarked, payable, %.
const tableRow = (texts, name) => { const i = texts.indexOf(name); return i < 1 ? null : texts.slice(i - 1, i + 10); };
// The date-wise row: name, emp id, then a letter for each marked (or ended unmarked) business day.
const gridRow = (texts, name, empId) => {
  const i = texts.lastIndexOf(name);
  assert.equal(texts[i + 1], empId);
  const out = [];
  for (let j = i + 2; j < texts.length && /^[PALH]$/.test(texts[j]); j++) out.push(texts[j]);
  return out;
};

test('the attendance PDF shows every person, the deactivated one included, as before', { skip }, async () => {
  const { res, texts } = await pdf();
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.equal(res.headers['content-type'], 'application/pdf');
  // 5 present + half day + leave + marked absent; the 10th ended unmarked: absent. (5 + 0.5) / 9 = 61 %.
  assert.deepEqual(tableRow(texts, 'Asha'), ['1', 'Asha', 'E-1', 'Worker', '5', '2', '1', '1', '0', '7.5', '61%']);
  // Deactivated: no automatic absence after the last marked day (bug R4). 2 / 9 = 22 %, payable 2 + 1 Sunday.
  assert.deepEqual(tableRow(texts, 'Ravi (I)'), ['2', 'Ravi (I)', 'E-2', 'Worker', '2', '0', '0', '0', '0', '3', '22%']);
  assert.deepEqual(tableRow(texts, 'Meena'), ['3', 'Meena', 'E-3', 'Worker', '0', '9', '0', '0', '0', '1', '0%']);
  // Summary box: totals of the three rows, average payable 11.5 / 3, attendance 7.5 / 27.
  for (const [value, label] of [['7', 'Present'], ['11', 'Absent'], ['1', 'Leave'], ['1', 'Half Day'], ['0', 'Unmarked'], ['3.8', 'Avg Payable'], ['28%', 'Avg Attendance']]) {
    assert.equal(texts[texts.indexOf(label) - 1], value, label);
  }
  assert.deepEqual(gridRow(texts, 'Asha', 'E-1'), ['P', 'P', 'P', 'P', 'P', 'H', 'L', 'A', 'A']);
  assert.deepEqual(gridRow(texts, 'Ravi (I)', 'E-2'), ['P', 'P']);
  assert.deepEqual(gridRow(texts, 'Meena', 'E-3'), Array(9).fill('A'));
  assert.ok(!texts.includes('Other'), 'another hospital\'s worker is drawn');
});

test('another hospital\'s worker is never shown in the PDF, even when asked for by id', { skip }, async () => {
  const { res, texts } = await pdf('&workerId=' + otherWorker.id);
  assert.equal(res.statusCode, 200);
  assert.ok(!texts.includes('Other'));
  assert.ok(!texts.includes('Other (I)'));
});

test('the PDF reads only workerId, date and status from each attendance row', { skip }, async () => {
  reportQueries.length = 0;
  assert.equal((await pdf()).res.statusCode, 200);
  assert.equal(reportQueries.length, 1);
  assert.equal(reportQueries[0].include, undefined);
  assert.deepEqual(Object.keys(reportQueries[0].select || {}).sort(), ['date', 'status', 'workerId']);
});

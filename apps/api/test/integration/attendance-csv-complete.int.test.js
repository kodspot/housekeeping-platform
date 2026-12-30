'use strict';

// Bug A6: the attendance CSV silently stopped at 10,000 attendance rows, so the later days of
// a long period showed everyone Absent, while the report screen (and PDF) counted them Present.
// Scenario: 40 workers marked Present on every working day (Sundays off) for a year, plus one
// who left after a month. The admin downloads the year's CSV for payroll: it must match the
// report screen, person by person (40 x 313 days = 12,520 rows, more than 10,000).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FROM = '2025-12-01';
const TO = '2026-11-30';
let prisma, app, token, otherToken, workingDays = 0;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');

  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Year CSV Hospital', slug: `year-csv-${tag}`, weeklyOffDays: [0] } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const workers = Array.from({ length: 41 }, (_, i) => ({ id: crypto.randomUUID(), orgId: org.id, name: `Worker ${i + 1}`, employeeId: `W-${i + 1}` }));
  await prisma.worker.createMany({ data: workers });
  const leaver = workers[40];

  // Attendance dates are @db.Date: UTC midnight of the India date.
  const rows = [];
  for (let t = Date.parse(FROM + 'T00:00:00Z'), n = 0; t <= Date.parse(TO + 'T00:00:00Z'); t += 86400000, n++) {
    const date = new Date(t);
    if (date.getUTCDay() === 0) continue; // Sunday off
    workingDays++;
    for (const w of workers) {
      if (w === leaver && workingDays > 25) continue;
      rows.push({ orgId: org.id, workerId: w.id, markedById: admin.id, date, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' });
    }
  }
  await prisma.attendance.createMany({ data: rows });
  await prisma.worker.update({ where: { id: leaver.id }, data: { isActive: false } });
  token = jwt.sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  // Another hospital's admin: must get only their own (empty) report.
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `year-csv-other-${tag}` } });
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

const get = (url, bearer) => app.inject({ method: 'GET', url: `/api/attendance/${url}?from=${FROM}&to=${TO}`, headers: { authorization: `Bearer ${bearer || token}` } });
function csvByEmployee(text) {
  const [header, ...lines] = text.split('\n');
  const cols = header.split(',');
  return new Map(lines.map(l => { const v = l.split(','); return [v[1], Object.fromEntries(cols.map((c, i) => [c, v[i]]))]; }));
}

test('the CSV of a year counts every marked day, the same as the report screen', { skip }, async () => {
  const [csvRes, screenRes] = [await get('report/csv'), await get('report')];
  assert.equal(csvRes.statusCode, 200, csvRes.body.slice(0, 200));
  assert.equal(screenRes.statusCode, 200, screenRes.body.slice(0, 200));
  const csv = csvByEmployee(csvRes.body);
  const screen = screenRes.json().workers;
  assert.equal(workingDays, 313);
  assert.equal(csv.size, 41);
  assert.equal(screen.length, 41);
  for (const s of screen) {
    const row = csv.get(s.worker.employeeId);
    assert.ok(row, `${s.worker.name} missing from the CSV`);
    assert.deepEqual(
      { present: row.Present, absent: row.Absent, payable: row['Payable Days'], percent: row['Attendance %'] },
      { present: String(s.present), absent: String(s.absent), payable: String(s.payableDays), percent: s.attendancePercent + '%' },
      `${s.worker.name}: CSV differs from the screen`
    );
  }
  // Every active worker: present all 313 working days, never absent.
  assert.deepEqual(csv.get('W-40'), {
    'Worker Name': 'Worker 40', 'Employee ID': 'W-40', Type: 'Worker', 'Total Days': '365', 'Working Days': '313',
    'Sundays+Holidays': '52', Present: '313', Absent: '0', Leave: '0', 'Half Day': '0', Unmarked: '0', 'Payable Days': '365', 'Attendance %': '100%',
    // Columns added at the end on 2026-12-30 (owner: offs, holidays, overtime and assumed finishes for the payment model)
    'Offs Allowed': '52', 'Offs Taken': '52', 'Off Days Worked': '0', 'Holidays Worked': '0', 'Overtime Minutes': '0', 'Assumed Finishes': '0'
  });
  // The one who left: 25 days, no absences after leaving.
  assert.equal(csv.get('W-41').Present, '25');
  assert.equal(csv.get('W-41').Absent, '0');
});

test('another hospital\'s admin gets none of these rows in their CSV', { skip }, async () => {
  const res = await get('report/csv', otherToken);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.split('\n').length, 1); // header only
});

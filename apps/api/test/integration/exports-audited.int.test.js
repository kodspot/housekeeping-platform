'use strict';

// M12 (DPDP: who exported personal data): every CSV/PDF export of a hospital's data leaves one
// row in that hospital's audit log (who, which export, which period or person). Scenario: an
// admin downloads the month's attendance CSV for payroll; months later the hospital must be
// able to say who took it. Another hospital's admin is refused as before and leaves no trace
// in this hospital; the owner (super admin) entering the hospital is recorded as the owner.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FROM = '2026-09-01';
const TO = '2026-09-30';
let prisma, app, org, other, admin, otherAdmin, owner, worker, token, otherToken, ownerToken;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const sign = (u) => jwt.sign({ userId: u.id, orgId: u.orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const tag = crypto.randomUUID().slice(0, 8);
  org = await prisma.organization.create({ data: { name: 'Export Audit Hospital', slug: `exp-audit-${tag}`, nabhEnabled: true, weeklyOffDays: [0] } });
  admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', role: 'ADMIN', email: `exp-admin-${tag}@example.invalid`, passwordHash: 'x' } });
  worker = await prisma.worker.create({ data: { orgId: org.id, name: 'Asha', employeeId: 'W-1' } });
  await prisma.attendance.create({ data: { orgId: org.id, workerId: worker.id, markedById: admin.id, date: new Date(FROM + 'T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });

  other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `exp-audit-other-${tag}`, nabhEnabled: true } });
  otherAdmin = await prisma.user.create({ data: { orgId: other.id, name: 'Other Admin', role: 'ADMIN', email: `exp-other-${tag}@example.invalid`, passwordHash: 'x' } });
  owner = await prisma.user.create({ data: { name: 'Owner', role: 'SUPER_ADMIN', email: `exp-owner-${tag}@example.invalid`, passwordHash: 'x' } });
  token = sign(admin); otherToken = sign(otherAdmin); ownerToken = sign(owner);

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

const get = (url, bearer, orgHeader) => app.inject({
  method: 'GET', url: '/api' + url,
  headers: { authorization: `Bearer ${bearer}`, ...(orgHeader ? { 'x-org-id': orgHeader } : {}) }
});

// The audit row is written without holding up the download: wait for it.
async function rowsFor(actorId, action) {
  for (let i = 0; i < 40; i++) {
    const rows = await prisma.auditLog.findMany({ where: { actorId, action } });
    if (rows.length) return rows;
    await new Promise(r => setTimeout(r, 50));
  }
  return [];
}
const pick = (r) => ({ orgId: r.orgId, actorType: r.actorType, entityType: r.entityType, entityId: r.entityId, newValue: r.newValue });

const exportsToCheck = [
  { name: 'attendance CSV', url: () => `/attendance/report/csv?from=${FROM}&to=${TO}`, action: 'attendance_report_csv_exported', entity: () => [null, null], value: { from: FROM, to: TO } },
  { name: 'attendance PDF', url: () => `/attendance/report/pdf?from=${FROM}&to=${TO}`, action: 'attendance_report_pdf_exported', entity: () => [null, null], value: { from: FROM, to: TO } },
  { name: 'one person\'s attendance PDF', url: () => `/attendance/report/individual/pdf?id=${worker.id}&type=worker&from=${FROM}&to=${TO}`, action: 'attendance_individual_pdf_exported', entity: () => [null, null], value: () => ({ from: FROM, to: TO, employeeId: worker.id, type: 'worker' }) },
  { name: 'cleaning CSV', url: () => `/cleaning-records/export?from=${FROM}&to=${TO}`, action: 'cleaning_records_exported', entity: () => [null, null], value: { from: FROM, to: TO } },
  { name: 'NABH PDF', url: () => `/nabh/report/pdf?from=${FROM}&to=${TO}`, action: 'nabh_report_pdf_exported', entity: () => [null, null], value: { from: FROM, to: TO } },
  { name: 'full hospital report', url: () => `/reports/full?from=${FROM}&to=${TO}`, action: 'full_report_exported', entity: () => [null, null], value: { from: FROM, to: TO } },
  { name: 'Employee 360 PDF', url: () => `/employee360/${worker.id}/report.pdf?type=worker&from=${FROM}&to=${TO}`, action: 'employee360_pdf_exported', entity: () => [null, null], value: () => ({ from: FROM, to: TO, employeeId: worker.id, type: 'worker' }) }
];

for (const e of exportsToCheck) {
  test(`downloading the ${e.name} leaves one audit row in the hospital`, { skip }, async () => {
    const res = await get(e.url(), token);
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    const rows = await rowsFor(admin.id, e.action);
    assert.equal(rows.length, 1, `no audit row for the ${e.name}`);
    const [entityType, entityId] = e.entity();
    const value = typeof e.value === 'function' ? e.value() : e.value;
    assert.deepEqual(pick(rows[0]), { orgId: org.id, actorType: 'admin', entityType, entityId, newValue: value });
  });
}

// Review of M12: the person's day list reads audit rows by the worker's id as attendance edits.
// An admin downloading this month's PDFs must not show up there as an edit ('✎', 'edited x1').
test('downloading a person\'s PDFs this month adds no edit to their Employee 360 days', { skip }, async () => {
  const person = await prisma.worker.create({ data: { orgId: org.id, name: 'Ravi', employeeId: `W-${crypto.randomUUID().slice(0, 6)}` } });
  const exportRows = () => prisma.auditLog.count({ where: { orgId: org.id, actorId: admin.id, action: { in: ['employee360_pdf_exported', 'attendance_individual_pdf_exported'] } } });
  const before = await exportRows();
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // India date
  const period = `from=${today.slice(0, 8)}01&to=${today}`;
  for (const url of [`/employee360/${person.id}/report.pdf?type=worker&${period}`, `/attendance/report/individual/pdf?id=${person.id}&type=worker&${period}`]) {
    const res = await get(url, token);
    assert.equal(res.statusCode, 200, url);
  }
  // Wait for both export rows before reading the days.
  for (let i = 0; i < 40 && await exportRows() < before + 2; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(await exportRows(), before + 2);
  const res = await get(`/employee360/${person.id}/days?type=worker&${period}`, token);
  assert.equal(res.statusCode, 200);
  const actions = JSON.parse(res.body).days.flatMap(d => d.audit.map(a => a.action));
  assert.deepEqual(actions, []);
});

test('another hospital\'s admin is refused one of our people and leaves nothing here', { skip }, async () => {
  for (const url of [`/employee360/${worker.id}/report.pdf?type=worker&from=${FROM}&to=${TO}`, `/attendance/report/individual/pdf?id=${worker.id}&type=worker&from=${FROM}&to=${TO}`]) {
    const res = await get(url, otherToken);
    assert.equal(res.statusCode, 404, url);
  }
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await prisma.auditLog.count({ where: { actorId: otherAdmin.id } }), 0);
});

test('another hospital\'s own export is written to its own log, never ours', { skip }, async () => {
  const res = await get(`/attendance/report/csv?from=${FROM}&to=${TO}`, otherToken);
  assert.equal(res.statusCode, 200);
  const rows = await rowsFor(otherAdmin.id, 'attendance_report_csv_exported');
  assert.deepEqual(rows.map(r => r.orgId), [other.id]);
});

test('the owner exporting inside a hospital is recorded there as the owner', { skip }, async () => {
  const res = await get(`/attendance/report/csv?from=${FROM}&to=${TO}`, ownerToken, org.id);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const rows = await rowsFor(owner.id, 'attendance_report_csv_exported');
  assert.deepEqual(rows.map(pick), [{ orgId: org.id, actorType: 'super_admin', entityType: null, entityId: null, newValue: { from: FROM, to: TO } }]);
});

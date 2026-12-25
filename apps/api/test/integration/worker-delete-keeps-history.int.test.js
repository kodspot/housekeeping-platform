'use strict';

// Permanently deleting a worker must not erase their history: the database deletes a
// worker's attendance, punches and leave rows with them (onDelete: Cascade). With any of
// those the worker stays archived (409 with the counts), as a supervisor's linked worker
// with attendance does (supervisors.js). Cleaning records are not deleted with a worker:
// since the first version the delete only unlinks them, and that stays as it was.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = new Date('2026-09-17T00:00:00Z');
let prisma, app, A, B;

async function seedHospital(label) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: `${label} ${tag} Hospital`, slug: `wdel-${label.toLowerCase()}-${tag}` } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: `${label} Admin`, email: `admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: `${label} Sup`, email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const room = await prisma.location.create({ data: { orgId, name: 'Room 1', type: 'ROOM', qrCode: `WDEL${tag.toUpperCase()}R` } });
  const policy = await prisma.leavePolicy.create({ data: { orgId, name: 'Casual', code: `C${tag.slice(0, 4)}`, type: 'PAID' } });
  const worker = (name) => prisma.worker.create({ data: { orgId, name: `${label} ${name}`, isActive: false } });
  const w = {
    noHistory: await worker('No history'), attendance: await worker('Attendance'), punch: await worker('Punch'),
    leaveRequest: await worker('Leave request'), leaveCredit: await worker('Leave credit'), cleaning: await worker('Cleaning')
  };
  await prisma.attendance.create({ data: { orgId, workerId: w.attendance.id, markedById: sup.id, date: DAY, shift: 'GENERAL', status: 'PRESENT' } });
  await prisma.timePunch.create({ data: { orgId, workerId: w.punch.id, punchTime: new Date('2026-09-17T03:30:00Z'), punchType: 'IN', date: DAY, shift: 'GENERAL' } });
  await prisma.leaveRequest.create({ data: { orgId, workerId: w.leaveRequest.id, policyId: policy.id, fromDate: DAY, toDate: DAY, days: 1 } });
  await prisma.leaveTransaction.create({ data: { orgId, workerId: w.leaveCredit.id, policyId: policy.id, type: 'CREDIT', amount: 1, balanceAfter: 1, reason: 'Monthly accrual' } });
  const cleaning = await prisma.cleaningRecord.create({ data: { orgId, locationId: room.id, supervisorId: sup.id, workers: { connect: [{ id: w.cleaning.id }] } } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { token, w, cleaning };
}

const del = (as, worker) => app.inject({ method: 'DELETE', url: `/api/workers/${worker.id}/permanent`, headers: { authorization: `Bearer ${as.token}` } });
const exists = async (worker) => !!(await prisma.worker.findUnique({ where: { id: worker.id } }));

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('a worker with attendance, punches or leave stays archived', { skip }, async () => {
  const none = { attendance: 0, timePunches: 0, leaveRequests: 0, leaveTransactions: 0 };
  const cases = [
    ['attendance', { attendance: 1 }], ['punch', { timePunches: 1 }], ['leaveRequest', { leaveRequests: 1 }],
    ['leaveCredit', { leaveTransactions: 1 }]
  ];
  for (const [key, counts] of cases) {
    const res = await del(A, A.w[key]);
    assert.equal(res.statusCode, 409, `${key}: ${res.body}`);
    const { error, ...rest } = res.json();
    assert.match(error, /remain archived/);
    assert.deepEqual(rest, { ...none, ...counts }, key);
    assert.ok(await exists(A.w[key]), `${key}: worker kept`);
  }
  assert.equal(await prisma.attendance.count({ where: { workerId: A.w.attendance.id } }), 1);
  assert.equal(await prisma.timePunch.count({ where: { workerId: A.w.punch.id } }), 1);
  assert.equal(await prisma.leaveRequest.count({ where: { workerId: A.w.leaveRequest.id } }), 1);
  assert.equal(await prisma.leaveTransaction.count({ where: { workerId: A.w.leaveCredit.id } }), 1);
});

test('a worker with only cleaning records can still be deleted; the records stay, unlinked', { skip }, async () => {
  const res = await del(A, A.w.cleaning);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await exists(A.w.cleaning), false);
  const record = await prisma.cleaningRecord.findUnique({ where: { id: A.cleaning.id }, include: { workers: true } });
  assert.ok(record, 'the cleaning record is kept');
  assert.deepEqual(record.workers, []);
});

test('a worker with no history can still be deleted, by their own hospital only', { skip }, async () => {
  const other = await del(B, A.w.noHistory);
  assert.equal(other.statusCode, 404, other.body);
  assert.ok(await exists(A.w.noHistory), 'another hospital must not delete it');
  const res = await del(A, A.w.noHistory);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await exists(A.w.noHistory), false);
});

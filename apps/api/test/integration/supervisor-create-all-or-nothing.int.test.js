'use strict';

// Creating a supervisor makes two rows: the login (User) and a linked Worker for the
// supervisor's own attendance. Bug A22: when a worker already used the employee ID, the
// Worker failed after the login was saved, so the admin saw an error but the login existed,
// saving again said the e-mail was taken, and that supervisor's attendance screen failed
// every time. Editing had the same flaw: the login and its audit row were saved, the linked
// Worker kept the old employee ID. Now both rows are saved or neither, on create and edit.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, A, B;

async function seedHospital(label) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: `${label} ${tag} Hospital`, slug: `supnew-${label.toLowerCase()}-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: `${label} Admin`, email: `admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const worker = await prisma.worker.create({ data: { orgId: org.id, name: `${label} Worker`, employeeId: `EMP-${tag}` } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId: org.id, tag, token, worker };
}

const create = (as, body) => app.inject({
  method: 'POST', url: '/api/supervisors', headers: { authorization: `Bearer ${as.token}` },
  payload: { password: 'Wall-Test-Passw0rd!', ...body }
});
const edit = (as, id, body) => app.inject({
  method: 'PATCH', url: `/api/supervisors/${id}`, headers: { authorization: `Bearer ${as.token}` }, payload: body
});
// [employee ID, phone, active] of the login and of its linked worker
const rows = async (id) => {
  const user = await prisma.user.findUnique({ where: { id } });
  const worker = await prisma.worker.findFirst({ where: { linkedUserId: id } });
  return { user: [user.employeeId, user.phone, user.isActive], worker: worker && [worker.employeeId, worker.phone, worker.isActive] };
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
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

test('an employee ID a worker already uses gives an error and leaves no login behind', { skip }, async () => {
  const email = `clash-${A.tag}@example.invalid`;
  const res = await create(A, { name: 'Clash Sup', email, employeeId: A.worker.employeeId });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(await prisma.user.count({ where: { orgId: A.orgId, email } }), 0, 'no login may exist after the error');
  assert.equal(await prisma.worker.count({ where: { orgId: A.orgId, email } }), 0);
  assert.equal(await prisma.auditLog.count({ where: { orgId: A.orgId, action: 'supervisor_created' } }), 0);
  // The admin corrects the ID and saves again: it works.
  const again = await create(A, { name: 'Clash Sup', email, employeeId: `SUP-${A.tag}` });
  assert.equal(again.statusCode, 200, again.body);
});

test('a normal create still makes the login and its linked worker', { skip }, async () => {
  const email = `new-${A.tag}@example.invalid`;
  // Another hospital's worker with the same employee ID does not matter.
  const res = await create(A, { name: 'New Sup', email, phone: '9000000001', employeeId: B.worker.employeeId });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.deepEqual(Object.keys(body).sort(), ['createdAt', 'designation', 'email', 'id', 'name', 'phone', 'role']);
  const user = await prisma.user.findFirst({ where: { orgId: A.orgId, email } });
  assert.equal(user.id, body.id);
  assert.equal(user.role, 'SUPERVISOR');
  const linked = await prisma.worker.findFirst({ where: { linkedUserId: user.id } });
  assert.deepEqual(
    { orgId: linked.orgId, type: linked.type, name: linked.name, phone: linked.phone, email: linked.email, employeeId: linked.employeeId, designation: linked.designation },
    { orgId: A.orgId, type: 'SUPERVISOR', name: 'New Sup', phone: '9000000001', email, employeeId: B.worker.employeeId, designation: 'Supervisor' }
  );
});

test('an edit to an employee ID a worker already uses gives an error and saves nothing', { skip }, async () => {
  const made = await create(A, { name: 'Edit Sup', email: `edit-${A.tag}@example.invalid`, phone: '9000000002', employeeId: `SUPE-${A.tag}` });
  assert.equal(made.statusCode, 200, made.body);
  const { id } = made.json();
  const audits = () => prisma.auditLog.count({ where: { orgId: A.orgId, entityId: id, action: 'supervisor_updated' } });

  const res = await edit(A, id, { employeeId: A.worker.employeeId, phone: '9000000003' });
  assert.equal(res.statusCode, 409, res.body);
  const unchanged = [`SUPE-${A.tag}`, '9000000002', true];
  assert.deepEqual(await rows(id), { user: unchanged, worker: unchanged }, 'nothing may be saved after the error');
  assert.equal(await audits(), 0, 'no audit row for a change that was not saved');

  // Another hospital's admin cannot edit it.
  const other = await edit(B, id, { phone: '9000000004' });
  assert.equal(other.statusCode, 404, other.body);

  // A free employee ID saves both rows; the answer keeps its shape.
  const ok = await edit(A, id, { employeeId: `SUPF-${A.tag}`, phone: '9000000003' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(Object.keys(ok.json()).sort(), ['designation', 'email', 'id', 'isActive', 'name', 'phone']);
  const saved = [`SUPF-${A.tag}`, '9000000003', true];
  assert.deepEqual(await rows(id), { user: saved, worker: saved });
  assert.equal(await audits(), 1);
});

test('a login the bug left without a linked worker: edits save nothing until its employee ID is free', { skip }, async () => {
  // As bug A22 left it: a supervisor login whose employee ID a worker uses, and no linked worker.
  const user = await prisma.user.create({
    data: { orgId: A.orgId, name: 'Old Sup', email: `old-${A.tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR', phone: '9000000005', employeeId: A.worker.employeeId }
  });
  const res = await edit(A, user.id, { isActive: false });
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(await rows(user.id), { user: [A.worker.employeeId, '9000000005', true], worker: null }, 'nothing may be saved after the error');

  // Changing the employee ID on the Supervisors page repairs it: the linked worker is made.
  const fixed = await edit(A, user.id, { employeeId: `SUPO-${A.tag}` });
  assert.equal(fixed.statusCode, 200, fixed.body);
  const saved = [`SUPO-${A.tag}`, '9000000005', true];
  assert.deepEqual(await rows(user.id), { user: saved, worker: saved });
});

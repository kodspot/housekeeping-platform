'use strict';

// BUGS.md G1 (second half): the super admin's worker form sends '' for every empty box.
// Creating a worker with no e-mail was refused ("email: Invalid email"), and saving a worker
// with no employee ID stored '' as its ID. A hospital allows each employee ID once, so the
// second worker saved that way was refused as "Duplicate entry".
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, owner, A;
const send = (method, url, payload) => inject({ method, url, payload, headers: { authorization: `Bearer ${owner}` } });

// The body the form builds (superadmin-dashboard.html, workerForm submit), with every optional box left empty.
const formBody = (name) => ({ name, employeeId: '', phone: '', email: '', department: '', designation: '' });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  const su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = require('jsonwebtoken').sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(stopApp);

test('a worker with no e-mail and no employee ID is created from the form', { skip }, async () => {
  const res = await send('POST', `/api/superadmin/organizations/${A.orgId}/workers`, formBody(`${A.marker} New`));
  assert.equal(res.statusCode, 200, res.body);
  const w = await prisma.worker.findUnique({ where: { id: res.json().id } });
  assert.deepEqual({ orgId: w.orgId, email: w.email, employeeId: w.employeeId }, { orgId: A.orgId, email: null, employeeId: null });
});

test('two workers without an employee ID can both be saved from the edit form', { skip }, async () => {
  const workers = [];
  for (const name of ['First', 'Second']) workers.push(await prisma.worker.create({ data: { orgId: A.orgId, name: `${A.marker} ${name}` } }));
  for (const w of workers) {
    const res = await send('PATCH', `/api/superadmin/workers/${w.id}`, formBody(w.name));
    assert.equal(res.statusCode, 200, `${w.name}: ${res.body}`);
  }
  const saved = await prisma.worker.findMany({ where: { id: { in: workers.map((w) => w.id) } }, select: { employeeId: true, email: true } });
  assert.deepEqual(saved, [{ employeeId: null, email: null }, { employeeId: null, email: null }]);
});

test('an employee ID typed on the form is still kept and still checked for duplicates', { skip }, async () => {
  const w = await prisma.worker.create({ data: { orgId: A.orgId, name: `${A.marker} Third` } });
  const typed = await send('PATCH', `/api/superadmin/workers/${w.id}`, { ...formBody(w.name), employeeId: `T-${A.marker}` });
  assert.equal(typed.statusCode, 200, typed.body);
  assert.equal((await prisma.worker.findUnique({ where: { id: w.id } })).employeeId, `T-${A.marker}`);
  const taken = await send('POST', `/api/superadmin/organizations/${A.orgId}/workers`, { ...formBody(`${A.marker} Fourth`), employeeId: `T-${A.marker}` });
  assert.equal(taken.statusCode, 409, taken.body);
});

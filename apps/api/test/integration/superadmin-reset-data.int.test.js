'use strict';

// "Reset all data" (POST /api/superadmin/organizations/:id/reset-data) had no test. When one of
// its steps failed, it left the hospital locked: its users got 503 and a new run was refused for
// 10 minutes. Now a failed run unlocks the hospital, and a later run finishes the reset.
// It also deleted the hospital's whole audit log, the settings history included. Those rows now
// stay (the reset still writes its own row); what else it deletes is unchanged.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { startApp, stopApp, seedHospital, snapshot, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A, B, owner;
let failTicketDelete = false; // makes the reset's ticket step fail once
// The route allows one run per address every 5 minutes; each run here comes from its own address unless one is given.
let lastAddress = 0;
const reset = async (hospital, address = ++lastAddress) => {
  const { slug } = await prisma.organization.findUnique({ where: { id: hospital.orgId }, select: { slug: true } });
  return inject({
    method: 'POST', url: `/api/superadmin/organizations/${hospital.orgId}/reset-data`, remoteAddress: `198.51.100.${address}`,
    headers: { authorization: `Bearer ${owner}` }, payload: { confirmSlug: slug, reason: 'Clearing test data before go-live' }
  });
};
const lockOf = async (hospital) => (await prisma.organization.findUnique({ where: { id: hospital.orgId }, select: { dataResetInProgress: true } })).dataResetInProgress;
const operational = (orgId) => Promise.all([
  prisma.cleaningRecord.count({ where: { orgId } }), prisma.ticket.count({ where: { orgId } }), prisma.attendance.count({ where: { orgId } }),
  prisma.dutyRoster.count({ where: { orgId } }), prisma.notification.count({ where: { orgId } }), prisma.floorCheckIn.count({ where: { orgId } }),
  prisma.roomVacancy.count({ where: { orgId } })
]);
const configuration = (orgId) => Promise.all([
  prisma.user.count({ where: { orgId } }), prisma.worker.count({ where: { orgId } }), prisma.location.count({ where: { orgId } }), prisma.workShift.count({ where: { orgId } })
]);
// A request by the hospital's admin, signed in `secondsAgo` (the reset ends every earlier session on purpose).
const adminRequest = async (hospital, secondsAgo = 0) => {
  const admin = await prisma.user.findFirst({ where: { orgId: hospital.orgId, role: 'ADMIN' } });
  const token = jwt.sign({ userId: admin.id, orgId: hospital.orgId, role: 'ADMIN', iat: Math.floor(Date.now() / 1000) - secondsAgo }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return inject({ method: 'GET', url: '/api/workers', headers: { authorization: `Bearer ${token}` } });
};

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  prisma.$use(async (params, next) => {
    if (failTicketDelete && params.model === 'Ticket' && params.action === 'deleteMany') {
      failTicketDelete = false;
      throw new Error('simulated database failure');
    }
    return next(params);
  });
  A = await seedHospital('A');
  B = await seedHospital('B');
  const su = await prisma.user.create({ data: { name: 'Owner', email: `owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = jwt.sign({ userId: su.id, orgId: null, role: 'SUPER_ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
after(stopApp);

test('a reset deletes the operational data and keeps the configuration; another hospital is untouched', { skip }, async () => {
  await prisma.auditLog.create({ data: { orgId: B.orgId, actorType: 'admin', action: 'worker_created', entityType: 'Test', entityId: B.marker } });
  const configBefore = await configuration(A.orgId);
  const rowsOfB = await snapshot(B.orgId);
  const auditOfB = await prisma.auditLog.count({ where: { orgId: B.orgId } });
  assert.ok((await operational(A.orgId)).every((n) => n > 0), 'the seeded hospital has data to reset');

  const res = await reset(A);
  assert.equal(res.statusCode, 200, res.body);

  assert.deepEqual(await operational(A.orgId), [0, 0, 0, 0, 0, 0, 0], 'records, tickets, attendance, rosters, notifications, check-ins, vacancies');
  assert.deepEqual(await configuration(A.orgId), configBefore, 'users, workers, rooms and work shifts stay');
  assert.equal(await prisma.auditLog.count({ where: { orgId: A.orgId, action: 'org_data_reset' } }), 1, 'the reset wrote its own row');
  assert.equal(await lockOf(A), false);
  assert.equal((await adminRequest(A, 60)).statusCode, 401, 'sessions from before the reset are ended');
  assert.equal((await adminRequest(A)).statusCode, 200, 'a new sign-in works');

  assert.equal(await snapshot(B.orgId), rowsOfB, 'the other hospital\'s rows are unchanged');
  assert.equal(await prisma.auditLog.count({ where: { orgId: B.orgId } }), auditOfB, 'and so is its audit history');
});

test('a run that fails part way unlocks the hospital, and running it again finishes the reset', { skip }, async () => {
  failTicketDelete = true;
  const failed = await reset(B);
  assert.equal(failed.statusCode, 500, failed.body);
  assert.equal(await lockOf(B), false, 'not left locked');
  assert.equal((await adminRequest(B)).statusCode, 200, 'its users are not shut out with 503');
  assert.ok((await prisma.ticket.count({ where: { orgId: B.orgId } })) > 0, 'the failed step deleted nothing');
  // The failed run used up its address's one run in 5 minutes, so the answer says to wait.
  assert.match(failed.json().error, /Wait 5 minutes, then run the reset again/);
  assert.equal((await reset(B, lastAddress)).statusCode, 429, 'an immediate retry from the same address is refused');

  const again = await reset(B);
  assert.equal(again.statusCode, 200, again.body);
  assert.deepEqual(await operational(B.orgId), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(await lockOf(B), false);
});

test('a reset keeps the hospital\'s audit history, its settings history included', { skip }, async () => {
  const { changeSetting, getSettings, settingHistory } = require('../../src/services/settings');
  const C = await seedHospital('C');
  const admin = await prisma.user.findFirst({ where: { orgId: C.orgId, role: 'ADMIN' } });
  const key = 'cleaning.vacantRooms';
  await changeSetting({ orgId: C.orgId, key, value: true, actor: admin, ctx: {} });
  const earlier = await prisma.auditLog.create({ data: { orgId: C.orgId, actorType: 'admin', action: 'worker_created', entityType: 'Test', entityId: C.marker } });

  const res = await reset(C);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await getSettings(C.orgId))[key], true, 'the setting stays, as it always did');
  assert.equal((await settingHistory(C.orgId, key)).length, 1, 'and so does its history on the Settings page');
  assert.ok(await prisma.auditLog.findUnique({ where: { id: earlier.id } }), 'the earlier audit rows are still there');
  assert.equal(res.json().deleted.auditLogs, 0, 'the answer keeps its shape: no audit rows deleted');
});

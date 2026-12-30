'use strict';

// Hospital wall, part 2: IDs inside request bodies and filters. Hospital B must not be
// able to link, read or change hospital A's records by putting A's ids into a request
// on B's own data (for example a cleaning record at A's room, or A's work shift on B's
// worker). For every such request, against two identical made-up hospitals:
//   1. control: the request with B's own ids must succeed (the request is valid);
//   2. attack: the same request with A's ids in the body or filter must not leak any of
//      A's names or ids, must leave A's rows unchanged, and must leave none of B's rows
//      pointing at an A record.
// Known holes are listed in KNOWN_HOLES with their BUGS.md id until they are fixed.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, stopApp, seedHospital, snapshot, changedTables, call, leakedFrom } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

// [method, path, body]. In the path, ":own.name" is always B's record. In the body or
// query, ":name" is the referenced hospital's record (B in the control, A in the attack).
const ROUTES = [
  ['POST', '/api/locations', { name: 'Wall child', type: 'ROOM', parentId: ':floor' }],
  ['PATCH', '/api/locations/:own.emptyRoom', { parentId: ':floor' }],
  ['POST', '/api/workers', { name: 'Wall new worker', workShiftId: ':workShift' }],
  ['PATCH', '/api/workers/:own.worker', { workShiftId: ':workShift' }],
  ['PUT', '/api/workers/:own.worker/assignments', { locationIds: [':room'] }],
  ['POST', '/api/work-shifts/:own.workShift/assign', { workerIds: [':worker'] }],
  ['POST', '/api/work-shifts/unassign', { workerIds: [':worker'] }],
  ['PUT', '/api/duty-roster/:own.roster/workers', { workerIds: [':worker'] }],
  ['POST', '/api/duty-roster', { date: ':tomorrow', shift: 'GENERAL', locationId: ':floor' }],
  ['POST', '/api/duty-roster/bulk', { date: ':inTwoDays', shift: 'GENERAL', locationIds: [':floor'] }],
  ['PATCH', '/api/duty-roster/:own.roster', { locationId: ':floor' }],
  ['POST', '/api/tickets', { locationId: ':room', title: 'Wall ticket' }],
  ['PATCH', '/api/tickets/:own.ticket', { assignedToId: ':supUser' }],
  ['POST', '/api/tickets/:own.ticket/resolve', { multipart: { note: 'wall test', workerIds: [':worker'] } }],
  ['POST', '/api/attendance/bulk', { date: ':today', shift: 'GENERAL', records: [{ workerId: ':worker', status: 'PRESENT' }] }],
  ['POST', '/api/attendance/admin-edit-full', { workerId: ':worker', date: ':today', targetShift: 'GENERAL', status: 'PRESENT', editReason: 'wall test' }],
  ['POST', '/api/attendance/worker-shift', { rosterId: ':own.roster', date: ':today', shift: 'GENERAL', workerId: ':worker', workShiftId: null }],
  ['POST', '/api/attendance/correct-worker', { date: ':today', shift: 'GENERAL', fromWorkerId: ':own.worker', toWorkerId: ':otherWorker', reason: 'wall test' }],
  ['POST', '/api/time-punch', { workerId: ':worker', punchType: 'OUT' }],
  ['POST', '/api/time-punch/bulk', { date: ':today', shift: 'GENERAL', punchType: 'OUT', workerIds: [':worker'] }],
  ['POST', '/api/time-punch/recalculate', { date: ':today', shift: 'GENERAL', workerId: ':worker' }],
  ['POST', '/api/time-punch/break', { date: ':today', shift: 'GENERAL', breakName: 'Tea Break', action: 'start', workerIds: [':worker'] }],
  ['POST', '/api/leave/apply', { workerId: ':worker', policyId: ':policy', fromDate: ':inTwoWeeks' }],
  ['POST', '/api/leave/adjust', { workerId: ':worker', policyId: ':policy', amount: 1, reason: 'wall test' }],
  ['POST', '/api/cleaning-records', { multipart: { locationId: ':emptyRoom', shift: 'GENERAL', workerIds: [':worker'] } }],
  ['GET', '/api/cleaning-records?locationId=:room'],
  ['GET', '/api/tickets?locationId=:room'],
  ['GET', '/api/workers/by-location/:room'],
  ['POST', '/api/floor-check-ins', { locationId: ':floor' }],
  ['POST', '/api/floor-check-ins/on-behalf', { supervisorId: ':supUser', locationId: ':floor', reason: 'wall test' }],
  ['POST', '/api/room-vacancies', { multipart: { locationId: ':room' } }],
  ['POST', '/api/room-vacancies/occupied', { locationId: ':vacantRoom' }]
];

// "METHOD path" -> BUGS.md id, for holes found and not yet fixed.
const KNOWN_HOLES = {};

// Paths only supervisors may use (admins get a plain 403).
const SUPERVISOR_ONLY = new Set(['POST /api/cleaning-records', 'POST /api/floor-check-ins', 'POST /api/room-vacancies', 'POST /api/room-vacancies/occupied']);

before(async () => { if (!skip) await startApp(); });
after(stopApp);

for (const [method, path, body] of ROUTES) {
  const name = `${method} ${path}`;
  test(`hospital wall (ids in request): ${name}`, { skip }, async (t) => {
    const A = await seedHospital('A');
    const B = await seedHospital('B');
    const route = { method, path, body };

    const aBefore = await snapshot(A.orgId);
    const role = SUPERVISOR_ONLY.has(name) ? 'SUPERVISOR' : 'ADMIN';
    const attack = await call(route, { pathRefs: B, bodyRefs: A, caller: B, role });
    const problems = [];
    if (leakedFrom(A, attack.body).length) problems.push(`answer (${attack.statusCode}) contains hospital A data`);
    const aAfter = await snapshot(A.orgId);
    if (aAfter !== aBefore) problems.push(`hospital A data changed (${changedTables(aBefore, aAfter).join(', ')})`);
    if (leakedFrom(A, await snapshot(B.orgId)).length) problems.push(`hospital B now points at hospital A records (status ${attack.statusCode})`);

    // Control after the attack, on the same state: proves the request itself is valid.
    const control = await call(route, { pathRefs: B, bodyRefs: B, caller: B, role });

    if (KNOWN_HOLES[name]) {
      t.todo(`known hole ${KNOWN_HOLES[name]}: ${problems.join('; ') || 'now fixed: remove it from KNOWN_HOLES'}`);
      return;
    }
    assert.deepEqual(problems, [], `hospital B reached hospital A through ids in the request (role ${role})`);
    assert.ok(control.statusCode < 300, `control (B with its own ids, same state) must succeed, got ${control.statusCode}: ${control.body.slice(0, 200)}`);
  });
}

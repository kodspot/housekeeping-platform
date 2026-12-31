'use strict';

// Hospital wall: hospital B's admin and supervisor must never read or change hospital
// A's data through any API path that takes an ID (CLAUDE.md rule 4).
//
// For every such path, against two identical made-up hospitals:
//   1. control: B's own user on B's own record must be served (proves the request is
//      valid, so a refusal of the attack really is the wall and not a typo);
//   2. attack: the same request with A's record must be refused, the answer must not
//      contain any of A's names or ids, and A's rows must be unchanged afterwards.
// Known holes are listed in KNOWN_HOLES with their BUGS.md id until they are fixed.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

// [method, path, body?]  — :name is replaced by that record's id in the hospital used.
const ROUTES = [
  ['GET', '/api/locations/:room'],
  ['GET', '/api/locations/:room/qr-image'],
  ['GET', '/api/locations/:room/qr-image-attendance'],
  ['GET', '/api/locations/:room/schedule'],
  ['GET', '/api/analytics/room/:room/history'],
  ['GET', '/api/workers/:worker'],
  ['GET', '/api/workers/:worker/assignments'],
  ['GET', '/api/workers/:worker/stats'],
  ['GET', '/api/workers/by-location/:room'],
  ['GET', '/api/employee360/:worker'],
  ['GET', '/api/employee360/:worker/days'],
  ['GET', '/api/employee360/:worker/report.pdf'],
  ['GET', '/api/leave/balances/:worker'],
  ['GET', '/api/supervisors/:supUser'],
  ['GET', '/api/supervisors/:supUser/stats'],
  ['GET', '/api/cleaning-records/:record'],
  ['GET', '/api/tickets/:ticket'],
  ['GET', '/api/work-shifts/:workShift'],
  ['GET', '/api/attendance/present-workers?date=:today&locationId=:floor'],
  ['GET', '/api/locations/qr/:roomQr'],
  ['PATCH', '/api/locations/:room', { name: 'Renamed room' }],
  ['PUT', '/api/locations/:room/schedule', { frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] }],
  ['PATCH', '/api/workers/:worker', { name: 'Renamed worker' }],
  ['PUT', '/api/workers/:worker/assignments', { locationIds: [':own.room'] }],
  ['PATCH', '/api/supervisors/:supUser', { name: 'Renamed supervisor' }],
  ['PATCH', '/api/supervisors/:supUser/password', { password: 'Wall-Test-Passw0rd!' }],
  ['PATCH', '/api/attendance/:attendance', { status: 'ABSENT' }],
  ['PUT', '/api/attendance/:attendance/times', { finish: ':now', reason: 'wall test' }],
  ['PATCH', '/api/time-punch/:punch', { punchTime: ':now' }],
  ['PATCH', '/api/cleaning-records/:record/flag', { flagReason: 'wall test' }],
  ['PATCH', '/api/tickets/:ticket', { priority: 'HIGH' }],
  ['POST', '/api/tickets/:assignedTicket/accept', {}],
  ['POST', '/api/tickets/:ticket/pickup', {}],
  ['POST', '/api/tickets/:ticket/resolve', { multipart: { note: 'wall test' } }],
  ['PATCH', '/api/duty-roster/:roster', { locationId: ':floor' }],
  ['PUT', '/api/duty-roster/:roster/workers', { workerIds: [':own.worker'] }],
  ['PATCH', '/api/work-shifts/:workShift', { name: 'Renamed shift' }],
  ['POST', '/api/work-shifts/:workShift/assign', { workerIds: [':own.worker'] }],
  ['PATCH', '/api/leave/policies/:policy', { name: 'Renamed policy' }],
  ['PATCH', '/api/leave/requests/:leaveRequest/review', { action: 'REJECTED' }],
  ['PATCH', '/api/notifications/:notification/read', {}],
  ['POST', '/api/room-vacancies/:vacancy/end', { reason: 'wall test' }],
  ['POST', '/api/room-vacancies/:vacancy/reject', { reason: 'wall test' }],
  ['POST', '/api/room-vacancies/:rejectedVacancy/unreject', {}],
  ['DELETE', '/api/notifications/:notification'],
  ['DELETE', '/api/time-punch/:punch'],
  ['DELETE', '/api/duty-roster/:roster'],
  ['DELETE', '/api/holidays/:holiday'],
  ['DELETE', '/api/attendance/planned-offs/:plannedOff'],
  ['DELETE', '/api/leave/requests/:leaveRequest'],
  ['DELETE', '/api/leave/policies/:policy'],
  ['DELETE', '/api/work-shifts/:workShift'],
  ['DELETE', '/api/locations/:emptyRoom'],
  ['DELETE', '/api/workers/:worker'],
  ['DELETE', '/api/workers/:inactiveWorker/permanent'],
  ['DELETE', '/api/supervisors/:supUser'],
  ['DELETE', '/api/supervisors/:inactiveSup/permanent']
];

// Paths whose control request cannot be built here; the attack is still checked.
// POST /api/attendance/:id/photo needs a camera upload in "advanced" mode.
// POST /api/floor-check-ins/:id/photo wants its photo in a field these helpers do not send.
// PUT /api/attendance/:id/times works only where the hospital keeps clock times: correct-times.int.test.js has its own control.
const ATTACK_ONLY = new Set(['PUT /api/attendance/:attendance/times', 'POST /api/attendance/:attendance/photo', 'POST /api/floor-check-ins/:checkIn/photo']);
ROUTES.push(['POST', '/api/attendance/:attendance/photo', null]);
ROUTES.push(['POST', '/api/floor-check-ins/:checkIn/photo', { multipart: {} }]);

// "METHOD path" -> BUGS.md id, for holes found and not yet fixed. Empty means none known.
const KNOWN_HOLES = {};

const { startApp, stopApp, seedHospital, snapshot, changedTables, call, leakedFrom } = require('./wall-helpers');

before(async () => { if (!skip) await startApp(); });
after(stopApp);

for (const [method, path, body] of ROUTES) {
  const name = `${method} ${path}`;
  test(`hospital wall: ${name}`, { skip }, async (t) => {
    // Fresh hospitals per path, so earlier changes or deletions cannot hide anything.
    const A = await seedHospital('A');
    const B = await seedHospital('B');

    const route = { method, path, body };
    let role = 'ADMIN';
    if (!ATTACK_ONLY.has(name)) {
      let control = await call(route, { pathRefs: B, bodyRefs: B, caller: B, role });
      if (control.statusCode === 403) { role = 'SUPERVISOR'; control = await call(route, { pathRefs: B, bodyRefs: B, caller: B, role }); }
      assert.ok(control.statusCode < 300, `control (B on its own record) must succeed, got ${control.statusCode}: ${control.body.slice(0, 200)}`);
    }

    const before = await snapshot(A.orgId);
    const results = [];
    for (const r of ['ADMIN', 'SUPERVISOR']) {
      const res = await call(route, { pathRefs: A, bodyRefs: A, caller: B, role: r });
      results.push({ role: r, status: res.statusCode, leaked: leakedFrom(A, res.body) });
    }
    const after = await snapshot(A.orgId);
    const changed = before !== after;

    const broken = results.filter((x) => x.status < 300 || x.leaked.length) .map((x) => `${x.role}: ${x.status}${x.leaked.length ? ' leaked ' + x.leaked.length : ''}`);
    const problems = [...broken, ...(changed ? [`hospital A data changed (${changedTables(before, after).join(', ')})`] : [])];
    if (KNOWN_HOLES[name]) {
      t.todo(`known hole ${KNOWN_HOLES[name]}: ${problems.join('; ') || 'now fixed: remove it from KNOWN_HOLES'}`);
      return;
    }
    assert.deepEqual(problems, [], `hospital B got through to hospital A (control role ${role})`);
  });
}

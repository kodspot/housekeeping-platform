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
const crypto = require('crypto');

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
  ['PATCH', '/api/locations/:room', { name: 'Renamed room' }],
  ['PUT', '/api/locations/:room/schedule', { frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] }],
  ['PATCH', '/api/workers/:worker', { name: 'Renamed worker' }],
  ['PUT', '/api/workers/:worker/assignments', { locationIds: [':ownRoom'] }],
  ['PATCH', '/api/supervisors/:supUser', { name: 'Renamed supervisor' }],
  ['PATCH', '/api/supervisors/:supUser/password', { password: 'Wall-Test-Passw0rd!' }],
  ['PATCH', '/api/attendance/:attendance', { status: 'ABSENT' }],
  ['PATCH', '/api/time-punch/:punch', { punchTime: ':now' }],
  ['PATCH', '/api/cleaning-records/:record/flag', { flagReason: 'wall test' }],
  ['PATCH', '/api/tickets/:ticket', { priority: 'HIGH' }],
  ['POST', '/api/tickets/:assignedTicket/accept', {}],
  ['POST', '/api/tickets/:ticket/pickup', {}],
  ['POST', '/api/tickets/:ticket/resolve', { multipart: { note: 'wall test' } }],
  ['PATCH', '/api/duty-roster/:roster', { locationId: ':floor' }],
  ['PUT', '/api/duty-roster/:roster/workers', { workerIds: [':ownWorker'] }],
  ['PATCH', '/api/work-shifts/:workShift', { name: 'Renamed shift' }],
  ['POST', '/api/work-shifts/:workShift/assign', { workerIds: [':ownWorker'] }],
  ['PATCH', '/api/leave/policies/:policy', { name: 'Renamed policy' }],
  ['PATCH', '/api/leave/requests/:leaveRequest/review', { action: 'REJECTED' }],
  ['PATCH', '/api/notifications/:notification/read', {}],
  ['DELETE', '/api/notifications/:notification'],
  ['DELETE', '/api/time-punch/:punch'],
  ['DELETE', '/api/duty-roster/:roster'],
  ['DELETE', '/api/holidays/:holiday'],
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
const ATTACK_ONLY = new Set(['POST /api/attendance/:attendance/photo']);
ROUTES.push(['POST', '/api/attendance/:attendance/photo', null]);

// "METHOD path" -> BUGS.md id, for holes found and not yet fixed. Empty means none known.
const KNOWN_HOLES = {};

let prisma;
let app;

const istDateOnly = (daysAgo = 0) => new Date(new Date(Date.now() + 5.5 * 3600000 - daysAgo * 86400000).toISOString().slice(0, 10) + 'T00:00:00Z');

async function seedHospital(label) {
  const tag = crypto.randomUUID().slice(0, 8);
  const marker = `WALL${label}${tag}`;
  const org = await prisma.organization.create({ data: { name: `${marker} Org`, slug: `wall-${label.toLowerCase()}-${tag}` } });
  const orgId = org.id;
  const today = istDateOnly(0);
  const admin = await prisma.user.create({ data: { orgId, name: `${marker} Admin`, email: `admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const supUser = await prisma.user.create({ data: { orgId, name: `${marker} Sup`, email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.worker.create({ data: { orgId, name: `${marker} Sup`, type: 'SUPERVISOR', linkedUserId: supUser.id } });
  const worker = await prisma.worker.create({ data: { orgId, name: `${marker} Worker`, employeeId: `E-${tag}` } });
  const building = await prisma.location.create({ data: { orgId, name: `${marker} Block`, type: 'BUILDING', qrCode: `wall-${tag}-b` } });
  const floor = await prisma.location.create({ data: { orgId, name: `${marker} Floor`, type: 'FLOOR', parentId: building.id, qrCode: `wall-${tag}-f` } });
  const room = await prisma.location.create({ data: { orgId, name: `${marker} Room`, type: 'ROOM', parentId: floor.id, qrCode: `wall-${tag}-r` } });
  const emptyRoom = await prisma.location.create({ data: { orgId, name: `${marker} Empty`, type: 'ROOM', parentId: floor.id, qrCode: `wall-${tag}-e` } });
  const inactiveWorker = await prisma.worker.create({ data: { orgId, name: `${marker} Former`, isActive: false } });
  const inactiveSup = await prisma.user.create({ data: { orgId, name: `${marker} FormerSup`, email: `former-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR', isActive: false } });
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: room.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  await prisma.workerAssignment.create({ data: { orgId, workerId: worker.id, locationId: room.id } });
  const workShift = await prisma.workShift.create({ data: { orgId, name: `${marker} Shift`, startHour: 9, endHour: 17 } });
  const record = await prisma.cleaningRecord.create({
    data: { orgId, locationId: room.id, supervisorId: supUser.id, workers: { connect: [{ id: worker.id }] }, images: { create: [{ imageUrl: `/images/uploads/${orgId}/wall.webp` }] } }
  });
  const ticket = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: `${marker} Ticket` } });
  const assignedTicket = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: `${marker} Assigned`, assignedToId: supUser.id } });
  const attendance = await prisma.attendance.create({ data: { orgId, workerId: worker.id, markedById: supUser.id, date: today, shift: 'GENERAL', status: 'PRESENT' } });
  const punch = await prisma.timePunch.create({ data: { orgId, workerId: worker.id, punchTime: new Date(Date.now() - 3600000), punchType: 'IN', date: today, shift: 'GENERAL' } });
  const roster = await prisma.dutyRoster.create({ data: { orgId, date: today, shift: 'GENERAL', locationId: floor.id, supervisorId: supUser.id, workers: { create: [{ workerId: worker.id }] } } });
  const holiday = await prisma.holiday.create({ data: { orgId, date: new Date('2027-01-26T00:00:00Z'), name: `${marker} Holiday` } });
  const policy = await prisma.leavePolicy.create({ data: { orgId, name: `${marker} Leave`, code: `L${tag.slice(0, 4)}`, type: 'PAID' } });
  const leaveRequest = await prisma.leaveRequest.create({ data: { orgId, workerId: worker.id, policyId: policy.id, fromDate: istDateOnly(-7), toDate: istDateOnly(-7), days: 1 } });
  const notification = await prisma.notification.create({ data: { orgId, userId: admin.id, type: 'ticket_created', title: `${marker} Note` } });

  const jwt = require('jsonwebtoken');
  const sign = (u) => jwt.sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return {
    orgId, marker,
    tokens: { ADMIN: sign(admin), SUPERVISOR: sign(supUser) },
    ids: {
      room: room.id, floor: floor.id, emptyRoom: emptyRoom.id, worker: worker.id, inactiveWorker: inactiveWorker.id,
      inactiveSup: inactiveSup.id, assignedTicket: assignedTicket.id, supUser: supUser.id, record: record.id, ticket: ticket.id,
      attendance: attendance.id, punch: punch.id, roster: roster.id, holiday: holiday.id, workShift: workShift.id,
      policy: policy.id, leaveRequest: leaveRequest.id, notification: notification.id
    }
  };
}

// Every row that belongs to a hospital, as stable text, to prove nothing changed.
async function snapshot(orgId) {
  const where = { orgId };
  const rows = await Promise.all([
    prisma.organization.findUnique({ where: { id: orgId } }),
    prisma.user.findMany({ where }), prisma.worker.findMany({ where }), prisma.location.findMany({ where }),
    prisma.cleaningSchedule.findMany({ where }), prisma.workerAssignment.findMany({ where }), prisma.workShift.findMany({ where }),
    prisma.cleaningRecord.findMany({ where, include: { images: true, workers: { select: { id: true } } } }),
    prisma.ticket.findMany({ where }), prisma.attendance.findMany({ where }), prisma.timePunch.findMany({ where }),
    prisma.dutyRoster.findMany({ where, include: { workers: true } }), prisma.holiday.findMany({ where }),
    prisma.leavePolicy.findMany({ where }), prisma.leaveRequest.findMany({ where }), prisma.notification.findMany({ where })
  ]);
  return JSON.stringify(rows, (k, v) => (Array.isArray(v) ? [...v].sort((a, b) => String(a && a.id).localeCompare(String(b && b.id))) : v));
}

function fill(value, target, own) {
  if (typeof value === 'string') {
    if (value === ':now') return new Date().toISOString();
    if (value === ':ownRoom') return own.ids.room;
    if (value === ':ownWorker') return own.ids.worker;
    return value.replace(/:([a-zA-Z]+)/g, (m, k) => (k in target.ids ? target.ids[k] : m));
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, target, own));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, target, own)]));
  return value;
}

let photo;
function multipart(fields) {
  const boundary = `----walltest${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="proof.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function call(method, pathTemplate, body, target, caller, role) {
  const headers = { authorization: `Bearer ${caller.tokens[role]}` };
  let payload;
  if (body && body.multipart) {
    const mp = multipart(fill(body.multipart, target, caller));
    payload = mp.payload;
    Object.assign(headers, mp.headers);
  } else if (body) {
    payload = fill(body, target, caller);
  }
  return app.inject({ method, url: fill(pathTemplate, target, caller), headers, ...(payload ? { payload } : {}) });
}

let fakeS3;
before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#888888' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x',
    RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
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
  if (fakeS3) fakeS3.close();
});

for (const [method, path, body] of ROUTES) {
  const name = `${method} ${path}`;
  test(`hospital wall: ${name}`, { skip }, async (t) => {
    // Fresh hospitals per path, so earlier changes or deletions cannot hide anything.
    const A = await seedHospital('A');
    const B = await seedHospital('B');

    let role = 'ADMIN';
    if (!ATTACK_ONLY.has(name)) {
      let control = await call(method, path, body, B, B, role);
      if (control.statusCode === 403) { role = 'SUPERVISOR'; control = await call(method, path, body, B, B, role); }
      assert.ok(control.statusCode < 300, `control (B on its own record) must succeed, got ${control.statusCode}: ${control.body.slice(0, 200)}`);
    }

    const before = await snapshot(A.orgId);
    const results = [];
    for (const r of ['ADMIN', 'SUPERVISOR']) {
      const res = await call(method, path, body, A, B, r);
      const leaked = [A.marker, ...Object.values(A.ids)].filter((s) => res.body.includes(s));
      results.push({ role: r, status: res.statusCode, leaked });
    }
    const changed = before !== (await snapshot(A.orgId));

    const broken = results.filter((x) => x.status < 300 || x.leaked.length) .map((x) => `${x.role}: ${x.status}${x.leaked.length ? ' leaked ' + x.leaked.length : ''}`);
    const problems = [...broken, ...(changed ? ['hospital A data changed'] : [])];
    if (KNOWN_HOLES[name]) {
      t.todo(`known hole ${KNOWN_HOLES[name]}: ${problems.join('; ') || 'now fixed: remove it from KNOWN_HOLES'}`);
      return;
    }
    assert.deepEqual(problems, [], `hospital B got through to hospital A (control role ${role})`);
  });
}

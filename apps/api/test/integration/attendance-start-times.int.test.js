'use strict';

// Start times with the mark (owner decisions 2026-12-30; W7).
// Workers start at 09:00; the supervisor arrives at 9:30 and saves attendance at 9:35. She
// gives the workers their real start time, together or one by one (09:00 for most, 09:25 for
// Nina). It is stored as the clock-in, with who entered it and when; nobody approves it.
// A worker marked Present with a reason and no photo is clocked in too (before: no clock-in).
// The tests use yesterday for stated times, so "not in the future" holds at any hour.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const indiaDay = (back) => new Date(Date.now() + 5.5 * 3600000 - back * 86400000).toISOString().slice(0, 10);
const TODAY = indiaDay(0), YESTERDAY = indiaDay(1);
const at = (day, hhmm) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();
let prisma, app, h, basic, other;

async function hospital(name, attendanceMode) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode, settings: { create: [{ key: 'attendance.clockTimes', value: true }] } } }); // a hospital that keeps clock times
  const orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Meena', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const day = await prisma.workShift.create({ data: { orgId, name: 'Day 9-5', startHour: 9, endHour: 17, autoDeductBreaks: false } });
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: day.id } });
  const workers = {};
  for (const n of ['Ravi', 'Nina', 'Asha', 'Mohan']) workers[n] = await prisma.worker.create({ data: { orgId, name: n } });
  const token = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, sup, workers, token, day };
}

const save = (who, date, records, more = {}) => app.inject({ method: 'POST', url: '/api/attendance/bulk', headers: { authorization: `Bearer ${who.token}` }, payload: { date, shift: 'GENERAL', records, ...more } });
const punches = (orgId, worker) => prisma.timePunch.findMany({ where: { orgId, workerId: worker.id }, orderBy: { createdAt: 'asc' }, select: { punchType: true, punchTime: true, createdAt: true, source: true, markedById: true, note: true, workShiftId: true } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
  h = await hospital('Starttimes', 'semi');
  basic = await hospital('Starttimesbasic', 'basic');
  other = await hospital('Starttimesother', 'semi');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('the supervisor gives each worker a real start time; it is the clock-in, with who entered it and when', { skip }, async () => {
  const { Ravi, Nina } = h.workers;
  const began = Date.now();
  const res = await save(h, YESTERDAY, [
    { workerId: Ravi.id, status: 'PRESENT', was: null, startTime: at(YESTERDAY, '09:00') },
    { workerId: Nina.id, status: 'PRESENT', was: null, startTime: at(YESTERDAY, '09:25') }
  ]);
  assert.equal(res.statusCode, 200, res.body);
  const [ravi] = await punches(h.orgId, Ravi), [nina] = await punches(h.orgId, Nina);
  assert.deepEqual([ravi.punchType, ravi.punchTime.toISOString(), ravi.source, ravi.markedById, ravi.note, ravi.workShiftId],
    ['IN', at(YESTERDAY, '09:00'), 'supervisor', h.sup.id, 'Start time entered with attendance', h.day.id]);
  assert.equal(nina.punchTime.toISOString(), at(YESTERDAY, '09:25'));
  assert.ok(ravi.createdAt.getTime() >= began - 1000, 'when it was entered is kept apart from the stated time');

  // The clock-out is judged from the stated start: Ravi on time, Nina 25 minutes late.
  const out = await app.inject({ method: 'POST', url: '/api/time-punch/bulk', headers: { authorization: `Bearer ${h.token}` }, payload: { date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [Ravi.id, Nina.id], punchTime: at(YESTERDAY, '17:00') } });
  assert.equal(out.statusCode, 200, out.body);
  const rows = await prisma.attendance.findMany({ where: { orgId: h.orgId, workerId: { in: [Ravi.id, Nina.id] } }, select: { workerId: true, lateByMins: true, totalWorkMins: true } });
  const byId = Object.fromEntries(rows.map(r => [r.workerId, [r.lateByMins, r.totalWorkMins]]));
  assert.deepEqual([byId[Ravi.id], byId[Nina.id]], [[0, 480], [25, 455]]);
});

test('today, saved with a reason and no photo: clocked in at the moment of saving', { skip }, async () => {
  const { Asha } = h.workers;
  const began = Date.now();
  const res = await save(h, TODAY, [{ workerId: Asha.id, status: 'PRESENT', was: null, note: 'No-selfie reason: phone off' }]);
  assert.equal(res.statusCode, 200, res.body);
  const list = await punches(h.orgId, Asha);
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].punchType, list[0].note], ['IN', 'Clocked in with attendance']);
  assert.ok(Math.abs(list[0].punchTime.getTime() - began) < 60000);

  // Saving her again (a changed note) does not clock her in twice.
  await save(h, TODAY, [{ workerId: Asha.id, status: 'PRESENT', was: 'PRESENT', note: 'No-selfie reason: phone lost' }]);
  assert.equal((await punches(h.orgId, Asha)).length, 1);
});

test('Absent, Leave and Half day get no clock-in; a past day gets one only from a stated time', { skip }, async () => {
  const { Mohan } = h.workers;
  await save(h, TODAY, [{ workerId: Mohan.id, status: 'ABSENT', was: null }]);
  assert.equal((await punches(h.orgId, Mohan)).length, 0);
  await save(h, YESTERDAY, [{ workerId: Mohan.id, status: 'PRESENT', was: null }]);
  assert.equal((await punches(h.orgId, Mohan)).length, 0, 'yesterday without a stated time: "now" would be the wrong day');
});

test('a start time in the future or on another day is refused, and nothing is saved', { skip }, async () => {
  const { Ravi } = other.workers;
  for (const startTime of [new Date(Date.now() + 3600000).toISOString(), at(indiaDay(5), '09:00')]) {
    const res = await save(other, TODAY, [{ workerId: Ravi.id, status: 'PRESENT', was: null, startTime }]);
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.json().error, /start time/i);
  }
  assert.equal(await prisma.attendance.count({ where: { orgId: other.orgId } }), 0);
  assert.equal(await prisma.timePunch.count({ where: { orgId: other.orgId } }), 0);
});

test('basic mode keeps no clock times', { skip }, async () => {
  const { Ravi } = basic.workers;
  const res = await save(basic, TODAY, [{ workerId: Ravi.id, status: 'PRESENT', was: null }]);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await prisma.timePunch.count({ where: { orgId: basic.orgId } }), 0);
});

test('another hospital cannot give this hospital\'s worker a start time', { skip }, async () => {
  const before = await prisma.timePunch.count({ where: { orgId: h.orgId } });
  const res = await save(other, YESTERDAY, [{ workerId: h.workers.Mohan.id, status: 'PRESENT', was: null, startTime: at(YESTERDAY, '09:00') }]);
  assert.equal(res.statusCode, 400, res.body);
  assert.equal(await prisma.timePunch.count({ where: { orgId: h.orgId } }), before);
  assert.equal(await prisma.timePunch.count({ where: { orgId: other.orgId } }), 0);
});

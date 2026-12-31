'use strict';

// Finish times (owner decisions 2026-12-30; bugs A1 and W6).
// A clock-out pressed "now" is the real finish only until 6 hours after the day's work shift
// ended, so a team working late is clocked out normally, while a Punch OUT the next morning
// no longer records a 25-hour day: the finish time is asked for. A day nobody clocked out is
// counted to the end of its work shift and marked "finish assumed" when the worker is next
// clocked in; the mark does not change and no overtime comes from it. A real finish entered
// later replaces the assumption. Day 9-5, breaks part of the paid day (an 8-hour day).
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
const at = (day, hhmm) => new Date(`${day}T${hhmm}:00+05:30`);
let prisma, app, h, other;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode: 'semi', settings: { create: [{ key: 'attendance.clockTimes', value: true }] } } }); // a hospital that keeps clock times
  const orgId = org.id;
  const jwt = require('jsonwebtoken');
  const user = async (userName, role) => {
    const u = await prisma.user.create({ data: { orgId, name: userName, role, email: `${userName.toLowerCase()}-${tag}@example.invalid`, passwordHash: 'x' } });
    return { id: u.id, token: jwt.sign({ userId: u.id, orgId, role }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  };
  const [admin, sup] = [await user('Admin', 'ADMIN'), await user('Meena', 'SUPERVISOR')];
  const day = await prisma.workShift.create({ data: { orgId, name: 'Day 9-5', startHour: 9, endHour: 17, autoDeductBreaks: false } });
  const allDay = await prisma.workShift.create({ data: { orgId, name: 'All day', startHour: 0, endHour: 23, endMin: 59, autoDeductBreaks: false } });
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: day.id } });
  return { orgId, admin, sup, day, allDay };
}

// A worker marked Present by the supervisor on `date` and clocked in at `inAt`, as the Save does.
async function workerAtWork(hosp, name, date, inAt, workShiftId) {
  const w = await prisma.worker.create({ data: { orgId: hosp.orgId, name, workShiftId: workShiftId || null } });
  const dateObj = new Date(date + 'T00:00:00Z');
  await prisma.attendance.create({ data: { orgId: hosp.orgId, workerId: w.id, markedById: hosp.sup.id, date: dateObj, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor', workShiftId: workShiftId || hosp.day.id, firstIn: inAt } });
  await prisma.timePunch.create({ data: { orgId: hosp.orgId, workerId: w.id, date: dateObj, shift: 'GENERAL', punchType: 'IN', punchTime: inAt, markedById: hosp.sup.id, source: 'supervisor' } });
  return w;
}
const post = (url, who, payload) => app.inject({ method: 'POST', url: '/api' + url, headers: { authorization: `Bearer ${who.token}` }, payload });
const dayOf = async (w, date) => {
  const a = await prisma.attendance.findFirst({ where: { workerId: w.id, date: new Date(date + 'T00:00:00Z') } });
  return a && { status: a.status, firstIn: a.firstIn && a.firstIn.toISOString(), lastOut: a.lastOut && a.lastOut.toISOString(), worked: a.totalWorkMins, overtime: a.overtimeMins, assumed: a.finishAssumed };
};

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
  h = await hospital('Finishtimes');
  other = await hospital('Finishtimesother');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('Punch OUT pressed the next morning: no 25-hour day, the finish time is asked for', { skip }, async () => {
  const ravi = await workerAtWork(h, 'Ravi', YESTERDAY, at(YESTERDAY, '09:00'));
  for (const [url, payload] of [['/time-punch', { workerId: ravi.id }], ['/time-punch/bulk', { workerIds: [ravi.id] }]]) {
    const res = await post(url, h.sup, { ...payload, date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT' });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().code, 'FINISH_TIME_NEEDED');
    assert.equal(res.json().shiftEnd, at(YESTERDAY, '17:00').toISOString());
  }
  assert.equal(await prisma.timePunch.count({ where: { workerId: ravi.id } }), 1, 'nothing was clocked');

  // She enters the real finish: 6:30 pm, with the reason. It is judged like any clock-out.
  const res = await post('/time-punch', h.sup, { workerId: ravi.id, date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT', punchTime: at(YESTERDAY, '18:30').toISOString(), note: 'Finish entered later: stayed for the deep clean' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await dayOf(ravi, YESTERDAY), { status: 'PRESENT', firstIn: at(YESTERDAY, '09:00').toISOString(), lastOut: at(YESTERDAY, '18:30').toISOString(), worked: 570, overtime: 90, assumed: false });
});

test('a team still at work is clocked out at the real time', { skip }, async () => {
  // "All day" ends at 23:59, so "now" is inside the 6 hours at any hour the test runs.
  const nina = await workerAtWork(h, 'Nina', TODAY, new Date(Date.now() - 60000), h.allDay.id);
  const res = await post('/time-punch', h.sup, { workerId: nina.id, date: TODAY, shift: 'GENERAL', punchType: 'OUT' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await dayOf(nina, TODAY)).assumed, false);
});

test('a clock time in the future, or on another day, is refused', { skip }, async () => {
  const asha = await workerAtWork(h, 'Asha F', YESTERDAY, at(YESTERDAY, '09:00'));
  for (const punchTime of [new Date(Date.now() + 3600000), at(indiaDay(6), '17:00')]) {
    const res = await post('/time-punch', h.sup, { workerId: asha.id, date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT', punchTime: punchTime.toISOString() });
    assert.equal(res.statusCode, 400, res.body);
  }
  assert.equal(await prisma.timePunch.count({ where: { workerId: asha.id } }), 1);
});

test('nobody clocked out: the next day\'s Save counts the day to the shift\'s end, marked "finish assumed"', { skip }, async () => {
  const mohan = await workerAtWork(h, 'Mohan', YESTERDAY, at(YESTERDAY, '09:30'));
  assert.deepEqual(await dayOf(mohan, YESTERDAY), { status: 'PRESENT', firstIn: at(YESTERDAY, '09:30').toISOString(), lastOut: null, worked: null, overtime: null, assumed: null }, 'until then: at work, no hours');

  const save = await post('/attendance/bulk', h.sup, { date: TODAY, shift: 'GENERAL', records: [{ workerId: mohan.id, status: 'PRESENT', was: null }] });
  assert.equal(save.statusCode, 200, save.body);
  assert.deepEqual(await dayOf(mohan, YESTERDAY), { status: 'PRESENT', firstIn: at(YESTERDAY, '09:30').toISOString(), lastOut: at(YESTERDAY, '17:00').toISOString(), worked: 450, overtime: 0, assumed: true });
  const today = await dayOf(mohan, TODAY);
  assert.ok(today.firstIn && !today.lastOut, 'today he shows as at work: a clock-in, no finish yet');
  // The admin's daily list carries the label's facts.
  const daily = await app.inject({ method: 'GET', url: '/api/attendance?date=' + YESTERDAY, headers: { authorization: `Bearer ${h.admin.token}` } });
  const listed = daily.json().records.find(r => r.worker && r.worker.id === mohan.id);
  assert.deepEqual([listed.finishAssumed, listed.lastOut], [true, at(YESTERDAY, '17:00').toISOString()]);

  // The supervisor learns he stayed until 5:45 pm and enters it: the assumption is replaced.
  const res = await post('/time-punch', h.sup, { workerId: mohan.id, date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT', punchTime: at(YESTERDAY, '17:45').toISOString(), note: 'Finish entered later' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await dayOf(mohan, YESTERDAY), { status: 'PRESENT', firstIn: at(YESTERDAY, '09:30').toISOString(), lastOut: at(YESTERDAY, '17:45').toISOString(), worked: 495, overtime: 0, assumed: false });
});

test('older than yesterday: only the admin enters the finish', { skip }, async () => {
  const day = indiaDay(3);
  const kiran = await workerAtWork(h, 'Kiran', day, at(day, '09:00'));
  const payload = { workerId: kiran.id, date: day, shift: 'GENERAL', punchType: 'OUT', punchTime: at(day, '18:00').toISOString() };
  const bySup = await post('/time-punch', h.sup, payload);
  assert.equal(bySup.statusCode, 400, bySup.body);
  assert.match(bySup.json().error, /today or yesterday/);
  const byAdmin = await post('/time-punch', h.admin, payload);
  assert.equal(byAdmin.statusCode, 200, byAdmin.body);
  assert.deepEqual([(await dayOf(kiran, day)).overtime, (await dayOf(kiran, day)).assumed], [60, false]);
});

test('another hospital cannot clock this hospital\'s worker out', { skip }, async () => {
  const lata = await workerAtWork(h, 'Lata', YESTERDAY, at(YESTERDAY, '09:00'));
  const res = await post('/time-punch', other.sup, { workerId: lata.id, date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT', punchTime: at(YESTERDAY, '17:00').toISOString() });
  assert.equal(res.statusCode, 404, res.body);
  const bulk = await post('/time-punch/bulk', other.sup, { workerIds: [lata.id], date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT', punchTime: at(YESTERDAY, '17:00').toISOString() });
  assert.equal(bulk.statusCode, 400, bulk.body);
  assert.equal(await prisma.timePunch.count({ where: { workerId: lata.id } }), 1);
});

// Production-vs-dev check, 31 Dec 2026: production could leave a clock-in on a day nobody saved.
test('a clock-in on a day nobody marked stays unmarked: the next clock-in never makes it a paid day', { skip }, async () => {
  const w = await workerAtWork(h, 'Unsaved', YESTERDAY, at(YESTERDAY, '09:00'));
  await prisma.attendance.deleteMany({ where: { workerId: w.id } });
  const res = await post('/attendance/bulk', h.sup, { date: TODAY, shift: 'GENERAL', records: [{ workerId: w.id, status: 'PRESENT' }] });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await dayOf(w, YESTERDAY), null, 'yesterday is as the hospital knows it');
  assert.equal((await dayOf(w, TODAY)).status, 'PRESENT');
});

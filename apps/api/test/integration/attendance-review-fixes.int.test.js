'use strict';

// Findings of the independent review of the attendance plan (30 Dec 2026), each proven here
// before its fix:
// 1. The Save clocks in every worker newly marked Present. When that mark was a mistake and is
//    corrected to Absent or Leave, the lone clock-in stayed: the worker read "clocked in", and
//    the next day's Save counted the day to the end of the work shift.
// 2. A day marked Absent or Leave that still has an old lone clock-in is not counted to the
//    shift's end when the worker is next clocked in.
// 3. Leave granted by the admin over a mark a supervisor had made kept the supervisor's
//    "source", so the rule "a mark set by the admin is locked for supervisors" missed it.
// 4. The list of people still clocked in can be asked for alone (a lighter answer for phones).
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
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: day.id } });
  return { orgId, admin, sup, day };
}
const worker = (hosp, name) => prisma.worker.create({ data: { orgId: hosp.orgId, name } });
const call = (method, url, who, payload) => app.inject({ method, url: '/api' + url, headers: { authorization: `Bearer ${who.token}` }, payload });
const save = (who, date, records, more = {}) => call('POST', '/attendance/bulk', who, { date, shift: 'GENERAL', records, ...more });
const dayOf = async (w, date) => {
  const a = await prisma.attendance.findFirst({ where: { workerId: w.id, date: new Date(date + 'T00:00:00Z') } });
  return a && { status: a.status, source: a.source, firstIn: !!a.firstIn, worked: a.totalWorkMins, assumed: a.finishAssumed };
};
const punchesOf = (w) => prisma.timePunch.findMany({ where: { workerId: w.id, isAutoBreak: false }, orderBy: { punchTime: 'asc' }, select: { punchType: true, note: true } });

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
  h = await hospital('Reviewfix');
  other = await hospital('Reviewfixother');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('saved Present by mistake, corrected to Absent: the clock-in the Save made goes with it', { skip }, async () => {
  const ravi = await worker(h, 'Ravi');
  assert.equal((await save(h.sup, TODAY, [{ workerId: ravi.id, status: 'PRESENT', was: null }])).statusCode, 200);
  assert.deepEqual(await punchesOf(ravi), [{ punchType: 'IN', note: 'Clocked in with attendance' }]);

  const fix = await save(h.sup, TODAY, [{ workerId: ravi.id, status: 'ABSENT', was: 'PRESENT' }], { reason: 'He did not come: ticked by mistake' });
  assert.equal(fix.statusCode, 200, fix.body);
  assert.deepEqual(await punchesOf(ravi), [], 'no clock-in is left for a worker marked Absent');
  assert.deepEqual(await dayOf(ravi, TODAY), { status: 'ABSENT', source: 'supervisor', firstIn: false, worked: null, assumed: null });
  await new Promise(r => setTimeout(r, 150));
  const log = await prisma.auditLog.findFirst({ where: { orgId: h.orgId, action: 'attendance_marked', actorId: h.sup.id }, orderBy: { createdAt: 'desc' } });
  assert.equal(log.oldValue.records[0].clockInRemoved, true, 'the history says the clock-in was removed with the correction');
});

test('a worker who really worked keeps the clock times when the mark is changed', { skip }, async () => {
  const nina = await worker(h, 'Nina');
  await save(h.sup, YESTERDAY, [{ workerId: nina.id, status: 'PRESENT', was: null, startTime: at(YESTERDAY, '09:00').toISOString() }]);
  await call('POST', '/time-punch', h.sup, { workerId: nina.id, date: YESTERDAY, shift: 'GENERAL', punchType: 'OUT', punchTime: at(YESTERDAY, '13:00').toISOString() });
  await save(h.sup, YESTERDAY, [{ workerId: nina.id, status: 'LEAVE', was: 'PRESENT' }], { reason: 'Went home unwell at 1' });
  assert.equal((await punchesOf(nina)).length, 2, 'a clock-in and a clock-out are real work: kept');
});

test('a day marked Absent with an old lone clock-in is not counted to the shift\'s end', { skip }, async () => {
  const asha = await worker(h, 'Asha');
  const date = new Date(YESTERDAY + 'T00:00:00Z');
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: asha.id, markedById: h.sup.id, date, shift: 'GENERAL', status: 'ABSENT', source: 'supervisor' } });
  await prisma.timePunch.create({ data: { orgId: h.orgId, workerId: asha.id, date, shift: 'GENERAL', punchType: 'IN', punchTime: at(YESTERDAY, '09:00'), markedById: h.sup.id, source: 'supervisor' } });
  assert.equal((await save(h.sup, TODAY, [{ workerId: asha.id, status: 'PRESENT', was: null }])).statusCode, 200);
  assert.deepEqual(await dayOf(asha, YESTERDAY), { status: 'ABSENT', source: 'supervisor', firstIn: false, worked: null, assumed: null });
});

test('leave granted by the admin over a supervisor\'s mark is the admin\'s mark: locked for supervisors', { skip }, async () => {
  const mohan = await worker(h, 'Mohan');
  await save(h.sup, TODAY, [{ workerId: mohan.id, status: 'ABSENT', was: null }]);
  const policy = await prisma.leavePolicy.create({ data: { orgId: h.orgId, name: 'Unpaid leave', code: 'UL', type: 'UNPAID' } });
  const grant = await call('POST', '/leave/apply', h.admin, { workerId: mohan.id, policyId: policy.id, fromDate: TODAY, reason: 'Approved by phone' });
  assert.ok(grant.statusCode < 300, grant.body);
  const row = await prisma.attendance.findFirst({ where: { workerId: mohan.id } });
  assert.deepEqual([row.status, row.source], ['LEAVE', 'admin']);
  const patch = await call('PATCH', '/attendance/' + row.id, h.sup, { status: 'PRESENT', editReason: 'x' });
  assert.equal(patch.statusCode, 403, patch.body);
  const bulk = await save(h.sup, TODAY, [{ workerId: mohan.id, status: 'PRESENT', was: 'LEAVE' }], { reason: 'x' });
  assert.equal(bulk.json().kept.length, 1);
  assert.equal((await prisma.attendance.findFirst({ where: { workerId: mohan.id } })).status, 'LEAVE');
});

test('the clock status can be asked for the people still clocked in only; another hospital sees none', { skip }, async () => {
  const kiran = await worker(h, 'Kiran'), lata = await worker(h, 'Lata');
  const date = new Date(YESTERDAY + 'T00:00:00Z');
  const floor = await prisma.location.create({ data: { orgId: h.orgId, name: 'Floor 1', type: 'FLOOR', qrCode: 'reviewfix-' + crypto.randomUUID().slice(0, 8) } });
  const roster = await prisma.dutyRoster.create({ data: { orgId: h.orgId, date, shift: 'GENERAL', locationId: floor.id, supervisorId: h.sup.id, workers: { create: [{ workerId: kiran.id }, { workerId: lata.id }] } } });
  assert.ok(roster.id);
  const punch = (w, punchType, hhmm) => prisma.timePunch.create({ data: { orgId: h.orgId, workerId: w.id, date, shift: 'GENERAL', punchType, punchTime: at(YESTERDAY, hhmm), markedById: h.sup.id, source: 'supervisor' } });
  await punch(kiran, 'IN', '09:00'); await punch(lata, 'IN', '09:00'); await punch(lata, 'OUT', '17:00');
  // The day shows the clock-in, as a Save or Punch IN leaves it where clock times are kept.
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: kiran.id, markedById: h.sup.id, date, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor', firstIn: at(YESTERDAY, '09:00') } });
  const all = await call('GET', `/time-punch/status?date=${YESTERDAY}&shift=GENERAL`, h.sup);
  assert.deepEqual(all.json().workers.map(w => w.name).sort(), ['Kiran', 'Lata'], 'as before');
  const open = await call('GET', `/time-punch/status?date=${YESTERDAY}&shift=GENERAL&open=1`, h.sup);
  assert.deepEqual(open.json().workers.map(w => [w.name, w.status]), [['Kiran', 'CLOCKED_IN']]);
  assert.deepEqual((await call('GET', `/time-punch/status?date=${YESTERDAY}&shift=GENERAL&open=1`, other.sup)).json().workers, []);
});

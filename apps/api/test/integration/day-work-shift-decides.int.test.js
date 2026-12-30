'use strict';

// W9 and W19: the work shift picked for the day decides its hours, and the day keeps its rule.
// Scenario (semi mode): Ravi is assigned to "Early 6-2". Today the supervisor marks him Present
// on "Day 9-5" (he covers the day shift). He clocks in at 09:00 and out at 17:00.
//   Before: the clock-out judged him by Early 6-2 (three hours late) and replaced the day's
//   work shift with it.
// A month later the admin moves Day 9-5 to 10-6 and the old day is refigured: it must still be
// judged by 9-5, the rule it was first judged by.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = '2026-09-17';
const ist = (hhmm) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();
let prisma, app, h, other;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const early = await prisma.workShift.create({ data: { orgId, name: 'Early 6-2', startHour: 6, endHour: 14 } });
  const day = await prisma.workShift.create({
    data: { orgId, name: 'Day 9-5', startHour: 9, endHour: 17, breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }] }
  });
  const worker = await prisma.worker.create({ data: { orgId, name: 'Ravi', workShiftId: early.id } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, worker, token, early, day };
}

const post = (url, token, payload) => app.inject({ method: 'POST', url: '/api' + url, headers: { authorization: `Bearer ${token}` }, payload });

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
  h = await hospital('Dayshift');
  other = await hospital('Dayshiftother');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('the clock-out is judged by the work shift picked for the day, and the day keeps it', { skip }, async () => {
  const mark = await post('/attendance/bulk', h.token, { date: DAY, shift: 'GENERAL', records: [{ workerId: h.worker.id, status: 'PRESENT', workShiftId: h.day.id }] });
  assert.equal(mark.statusCode, 200, mark.body);
  let res;
  for (const [punchType, at] of [['IN', '09:00'], ['OUT', '17:00']]) {
    res = await post('/time-punch', h.token, { workerId: h.worker.id, date: DAY, shift: 'GENERAL', punchType, punchTime: ist(at) });
    assert.equal(res.statusCode, 200, res.body);
  }
  const att = res.json().attendance;
  assert.equal(att.workShiftId, h.day.id, 'the day keeps Day 9-5');
  assert.equal(att.lateByMins, 0, 'on time for 09:00');
  assert.equal(att.expectedWorkMins, 450, '9-5 less the 30 minute lunch');
  assert.equal(att.totalWorkMins, 450);
  assert.equal(att.shiftRule.name, 'Day 9-5');
});

test('editing the work shift later does not re-judge the old day', { skip }, async () => {
  await prisma.workShift.update({ where: { id: h.day.id }, data: { startHour: 10, endHour: 18 } });
  const res = await post('/time-punch/recalculate', h.token, { date: DAY, shift: 'GENERAL', workerId: h.worker.id });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().recalculated, 1);
  const att = await prisma.attendance.findFirst({ where: { orgId: h.orgId, workerId: h.worker.id } });
  assert.deepEqual(
    [att.lateByMins, att.earlyByMins, att.expectedWorkMins, att.totalWorkMins, att.shiftRule.startHour, att.shiftRule.endHour],
    [0, 0, 450, 450, 9, 17]
  );
});

test('another hospital cannot clock this worker or refigure his day', { skip }, async () => {
  const punch = await post('/time-punch', other.token, { workerId: h.worker.id, date: DAY, shift: 'GENERAL', punchType: 'OUT', punchTime: ist('18:00') });
  assert.equal(punch.statusCode, 404, punch.body);
  const before = await prisma.attendance.findFirst({ where: { orgId: h.orgId, workerId: h.worker.id } });
  const recalc = await post('/time-punch/recalculate', other.token, { date: DAY, shift: 'GENERAL', workerId: h.worker.id });
  assert.equal(recalc.statusCode, 404, 'another hospital\'s worker is refused outright (it used to answer "0 refigured")');
  const after = await prisma.attendance.findFirst({ where: { orgId: h.orgId, workerId: h.worker.id } });
  assert.deepEqual(after, before);
  assert.equal(await prisma.attendance.count({ where: { orgId: other.orgId } }), 0);
});

'use strict';

// W16 (owner decision 2026-12-30): a clock-out never changes the day's mark.
// Scenario (semi mode, Day 9-5 with a 30 minute lunch): the supervisor marks Ravi Present.
// He leaves at 13:00.
//   Before: the clock-out turned his Present into Half day by itself ("auto"), half a payable
//   day, also when the clock-out was a wrong tap.
//   Now: the mark stays Present, the answer says the hours suggest Half day, and the
//   supervisor's own choice (PATCH) is what changes the mark. Later refiguring keeps it.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = new Date(Date.now() + 5.5 * 3600000 - 86400000).toISOString().slice(0, 10); // yesterday in India: supervisors may still clock it, and no clock time is in the future
const ist = (hhmm) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();
let prisma, app, h, other;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Meena', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const day = await prisma.workShift.create({
    data: { orgId, name: 'Day 9-5', startHour: 9, endHour: 17, breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }] }
  });
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: day.id } });
  const workers = [];
  for (const n of ['Ravi', 'Asha', 'Nina']) workers.push(await prisma.worker.create({ data: { orgId, name: n } }));
  const token = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, workers, token, supId: sup.id };
}

const call = (method, url, token, payload) => app.inject({ method, url: '/api' + url, headers: { authorization: `Bearer ${token}` }, payload });
const row = (id) => prisma.attendance.findFirst({ where: { workerId: id }, select: { id: true, status: true, halfDayType: true, source: true, totalWorkMins: true } });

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
  h = await hospital('Keepmark');
  other = await hospital('Keepmarkother');
  // The supervisor's marks, written directly: saving them through the page's Save would also
  // clock the workers in at this moment, and this scenario needs the 09:00 clock-in below.
  await prisma.attendance.createMany({ data: h.workers.map(w => ({ orgId: h.orgId, workerId: w.id, markedById: h.supId, date: new Date(DAY + 'T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' })) });
  const allIn = await call('POST', '/time-punch/bulk', h.token, { date: DAY, shift: 'GENERAL', punchType: 'IN', workerIds: h.workers.map(w => w.id), punchTime: ist('09:00') });
  assert.equal(allIn.statusCode, 200, allIn.body);
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('leaving at 13:00: the mark stays Present and the answer suggests Half day', { skip }, async () => {
  const [ravi] = h.workers;
  const res = await call('POST', '/time-punch', h.token, { workerId: ravi.id, date: DAY, shift: 'GENERAL', punchType: 'OUT', punchTime: ist('13:00') });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.attendance.status, 'PRESENT');
  assert.equal(body.attendance.source, 'supervisor');
  assert.deepEqual(body.markSuggestion, { attendanceId: body.attendance.id, status: 'HALF_DAY', halfDayType: 'FIRST_HALF', workedMins: 240, expectedMins: 450 });
});

test('the supervisor\'s choice changes the mark, and later refiguring keeps it', { skip }, async () => {
  const [ravi] = h.workers;
  const att = await row(ravi.id);
  const patch = await call('PATCH', '/attendance/' + att.id, h.token, { status: 'HALF_DAY', halfDayType: 'FIRST_HALF', editReason: 'Short hours at clock-out: 4 h 0 min worked' });
  assert.equal(patch.statusCode, 200, patch.body);
  const again = await call('POST', '/time-punch/recalculate', h.token, { date: DAY, shift: 'GENERAL', workerId: ravi.id });
  assert.equal(again.json().recalculated, 1);
  assert.deepEqual(await row(ravi.id), { id: att.id, status: 'HALF_DAY', halfDayType: 'FIRST_HALF', source: 'supervisor', totalWorkMins: 240 });
});

test('clocking several out together: full days suggest nothing, the short one is listed', { skip }, async () => {
  const [, asha, nina] = h.workers;
  const full = await call('POST', '/time-punch/bulk', h.token, { date: DAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [asha.id], punchTime: ist('17:00') });
  assert.deepEqual(full.json().markSuggestions, []);
  const short = await call('POST', '/time-punch/bulk', h.token, { date: DAY, shift: 'GENERAL', punchType: 'OUT', workerIds: [nina.id], punchTime: ist('11:00') });
  const list = short.json().markSuggestions;
  assert.deepEqual(list.map(s => [s.workerId, s.status, s.halfDayType, s.workedMins]), [[nina.id, 'HALF_DAY', 'FIRST_HALF', 120]]);
  assert.equal((await row(nina.id)).status, 'PRESENT');
});

test('another hospital cannot change this mark', { skip }, async () => {
  const att = await row(h.workers[1].id);
  const res = await call('PATCH', '/attendance/' + att.id, other.token, { status: 'HALF_DAY', halfDayType: 'FIRST_HALF' });
  assert.equal(res.statusCode, 404, res.body);
  assert.equal((await row(h.workers[1].id)).status, 'PRESENT');
});

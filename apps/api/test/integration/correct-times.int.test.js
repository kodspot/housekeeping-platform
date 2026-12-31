'use strict';

// A wrong start or finish time is corrected on the person's card (owner 31 Dec 2026): the day is
// figured again, and the admin sees who changed it, when, why and what it was before.
// Invented hospital: a work shift from 00:00 to 23:59 and one from 9 to 17, no fixed off days.
//
// Needs a disposable, migrated PostgreSQL database: INTEGRATION_DATABASE_URL=postgresql://...
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app;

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
});
after(async () => { if (skip) return; await app.close(); await prisma.$disconnect(); });

const key = (days) => new Date(Date.now() + 5.5 * 3600000 + days * 86400000).toISOString().slice(0, 10);
const YESTERDAY = key(-1);
const at = (day, time) => new Date(`${day}T${time}:00+05:30`).toISOString();

async function hospital(mode = 'semi') {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Invented ' + tag, slug: 'times-' + tag, attendanceMode: mode, weeklyOffDays: [] } });
  const orgId = org.id;
  await prisma.orgSetting.create({ data: { orgId, key: 'attendance.clockTimes', value: true } });
  const shift = await prisma.workShift.create({ data: { orgId, name: 'Nine to five', startHour: 9, endHour: 17 } });
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: shift.id } });
  const user = async (role) => {
    const u = await prisma.user.create({ data: { orgId, name: role + ' ' + tag, role, email: `${role}-${tag}@example.invalid`.toLowerCase(), passwordHash: 'x' } });
    const token = require('jsonwebtoken').sign({ userId: u.id, orgId, role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return { name: u.name, call: async (method, url, payload) => { const r = await app.inject({ method, url: '/api' + url, payload, headers: { authorization: `Bearer ${token}` } }); return { status: r.statusCode, body: r.json() }; } };
  };
  const [admin, sup] = [await user('ADMIN'), await user('SUPERVISOR')];
  const worker = await prisma.worker.create({ data: { orgId, name: 'Asha', workShiftId: shift.id } });
  const mark = async (who, day, startTime, status = 'PRESENT') => {
    const r = await who.call('POST', '/attendance/bulk', { date: day, shift: 'GENERAL', reason: 'test', records: [{ workerId: worker.id, status, ...(startTime ? { startTime: at(day, startTime) } : {}) }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return row(day);
  };
  const finish = async (day, time) => assert.equal((await sup.call('POST', '/time-punch', { workerId: worker.id, date: day, shift: 'GENERAL', punchType: 'OUT', punchTime: at(day, time) })).status, 200);
  const row = (day) => prisma.attendance.findFirst({ where: { orgId, workerId: worker.id, date: new Date(day + 'T00:00:00Z') } });
  const punches = async (day) => (await prisma.timePunch.findMany({ where: { orgId, workerId: worker.id, date: new Date(day + 'T00:00:00Z'), isAutoBreak: false }, orderBy: { punchTime: 'asc' } })).map((p) => [p.punchType, p.punchTime.toISOString()]);
  const listed = async (who, day) => (await who.call('GET', '/attendance?date=' + day)).body.records.find((r) => r.worker.id === worker.id);
  return { orgId, admin, sup, worker, mark, finish, row, punches, listed };
}

for (const mode of ['semi', 'advanced']) {
  test(`${mode}: a supervisor corrects yesterday's start and finish; the day is figured again and the admin sees the change`, { skip }, async () => {
    const h = await hospital(mode);
    await h.mark(h.sup, YESTERDAY, '10:00');
    await h.finish(YESTERDAY, '16:00');
    const before = await h.row(YESTERDAY);
    assert.deepEqual([before.lateByMins, before.earlyByMins], [60, 60]);

    const r = await h.sup.call('PUT', `/attendance/${before.id}/times`, { start: at(YESTERDAY, '09:00'), finish: at(YESTERDAY, '17:00'), reason: 'the clock was wrong' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const now = await h.row(YESTERDAY);
    assert.deepEqual([now.lateByMins, now.earlyByMins, now.status, now.finishAssumed], [0, 0, 'PRESENT', false]);
    assert.deepEqual(await h.punches(YESTERDAY), [['IN', at(YESTERDAY, '09:00')], ['OUT', at(YESTERDAY, '17:00')]], 'corrected, not added');

    await h.sup.call('PUT', `/attendance/${before.id}/times`, { finish: at(YESTERDAY, '17:30'), reason: 'stayed longer' });
    const c = (await h.listed(h.admin, YESTERDAY)).timesCorrected;
    assert.equal(c.by, h.sup.name);
    assert.equal(c.reason, 'stayed longer');
    assert.deepEqual(c.was, { start: at(YESTERDAY, '10:00'), finish: at(YESTERDAY, '16:00') }, 'the times before the first correction');
    const log = await prisma.auditLog.findMany({ where: { orgId: h.orgId, action: 'attendance_times_corrected' }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(log.map((l) => [l.oldValue.finish, l.newValue.finish]), [[at(YESTERDAY, '16:00'), at(YESTERDAY, '17:00')], [at(YESTERDAY, '17:00'), at(YESTERDAY, '17:30')]]);
  });
}

test('a missing finish is added; a start alone does not end a day that is still running', { skip }, async () => {
  const h = await hospital();
  const a = await h.mark(h.sup, YESTERDAY, '09:00');
  assert.equal((await h.sup.call('PUT', `/attendance/${a.id}/times`, { start: at(YESTERDAY, '09:20'), reason: 'came later' })).status, 200);
  let now = await h.row(YESTERDAY);
  assert.deepEqual([now.firstIn.toISOString(), now.lastOut], [at(YESTERDAY, '09:20'), null]);
  assert.equal((await h.sup.call('PUT', `/attendance/${a.id}/times`, { finish: at(YESTERDAY, '17:00'), reason: 'forgot to clock out' })).status, 200);
  now = await h.row(YESTERDAY);
  assert.deepEqual([now.lastOut.toISOString(), now.lateByMins], [at(YESTERDAY, '17:00'), 20]);
});

test('refused: no reason, finish before start, the future, a time inside a break, an absent day, an old day', { skip }, async () => {
  const h = await hospital('advanced');
  const a = await h.mark(h.sup, YESTERDAY, '09:00');
  await h.finish(YESTERDAY, '13:00'); // a break
  assert.equal((await h.sup.call('POST', '/time-punch', { workerId: h.worker.id, date: YESTERDAY, shift: 'GENERAL', punchType: 'IN', punchTime: at(YESTERDAY, '13:30') })).status, 200);
  await h.finish(YESTERDAY, '17:00');
  const before = await h.punches(YESTERDAY);
  const put = async (body) => (await h.sup.call('PUT', `/attendance/${a.id}/times`, body)).status;
  assert.equal(await put({ start: at(YESTERDAY, '09:10') }), 400);
  assert.equal(await put({ reason: 'nothing entered' }), 400);
  assert.equal(await put({ start: at(YESTERDAY, '17:30'), reason: 'wrong way round' }), 400);
  assert.equal(await put({ finish: at(key(1), '09:00'), reason: 'in the future' }), 400);
  assert.equal(await put({ finish: at(YESTERDAY, '13:10'), reason: 'before the break ended' }), 400);
  assert.deepEqual(await h.punches(YESTERDAY), before, 'nothing changed');
  await h.mark(h.sup, YESTERDAY, null, 'ABSENT');
  assert.equal(await put({ start: at(YESTERDAY, '09:10'), reason: 'absent that day' }), 400);

  const old = await h.mark(h.admin, key(-3), '09:00');
  assert.equal((await h.sup.call('PUT', `/attendance/${old.id}/times`, { start: at(key(-3), '09:10'), reason: 'too old' })).status, 400);
  assert.equal((await h.admin.call('PUT', `/attendance/${old.id}/times`, { start: at(key(-3), '09:10'), reason: 'the admin may' })).status, 200);
});

test('a day the admin set is not changed by a supervisor; another hospital is refused; a hospital without clock times too', { skip }, async () => {
  const h = await hospital(), other = await hospital();
  const a = await h.mark(h.admin, YESTERDAY, '09:00');
  const body = { start: at(YESTERDAY, '09:30'), reason: 'came later' };
  assert.equal((await h.sup.call('PUT', `/attendance/${a.id}/times`, body)).status, 403);
  for (const who of [other.admin, other.sup]) assert.equal((await who.call('PUT', `/attendance/${a.id}/times`, body)).status, 404);
  assert.deepEqual(await h.punches(YESTERDAY), [['IN', at(YESTERDAY, '09:00')]]);

  // Marked by the supervisor, times corrected by the admin: the admin's times stay.
  const b = await other.mark(other.sup, YESTERDAY, '09:00');
  assert.equal((await other.admin.call('PUT', `/attendance/${b.id}/times`, { finish: at(YESTERDAY, '17:00'), reason: 'from the register' })).status, 200);
  assert.equal((await other.sup.call('PUT', `/attendance/${b.id}/times`, body)).status, 403);

  await prisma.orgSetting.updateMany({ where: { orgId: h.orgId, key: 'attendance.clockTimes' }, data: { value: false } });
  assert.equal((await h.admin.call('PUT', `/attendance/${a.id}/times`, body)).status, 400);
});

for (const mode of ['semi', 'advanced']) {
  test(`${mode}: on a break, a corrected start does not end the day, and a finish is refused`, { skip }, async () => {
    const h = await hospital(mode);
    await prisma.workShift.updateMany({ where: { orgId: h.orgId }, data: { breaks: [{ name: 'Rest', startHour: 13, startMin: 0, durationMins: 30 }] } });
    const a = await h.mark(h.sup, YESTERDAY, '09:00');
    await prisma.timePunch.create({ data: { orgId: h.orgId, workerId: h.worker.id, date: a.date, shift: 'GENERAL', punchType: 'OUT', punchTime: at(YESTERDAY, '13:00'), source: 'supervisor', note: 'Rest' } });
    const put = (body) => h.sup.call('PUT', `/attendance/${a.id}/times`, { reason: 'came earlier', ...body });
    const r = await put({ start: at(YESTERDAY, '08:00') });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.markSuggestion || null, null, 'nobody is asked about a half day');
    const now = await h.row(YESTERDAY);
    assert.deepEqual([now.firstIn.toISOString(), now.lastOut, now.status], [at(YESTERDAY, '08:00'), null, 'PRESENT']);
    const finish = await put({ finish: at(YESTERDAY, '17:00') });
    assert.equal(finish.status, 400);
    assert.match(finish.body.error, /break of this day was not ended/);
    assert.equal((await h.punches(YESTERDAY)).length, 2);
  });
}

test('a clock-out that was sent twice: the corrected finish is the one that counts', { skip }, async () => {
  for (const time of ['17:00', '15:30']) {
    const h = await hospital();
    const a = await h.mark(h.sup, YESTERDAY, '09:00');
    await h.finish(YESTERDAY, '16:00');
    await h.finish(YESTERDAY, '16:05');
    const r = await h.sup.call('PUT', `/attendance/${a.id}/times`, { finish: at(YESTERDAY, time), reason: 'left at another time' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await h.row(YESTERDAY)).lastOut.toISOString(), at(YESTERDAY, time));
    assert.deepEqual(await h.punches(YESTERDAY), [['IN', at(YESTERDAY, '09:00')], ['OUT', at(YESTERDAY, time)]]);
    const log = await prisma.auditLog.findFirst({ where: { orgId: h.orgId, action: 'attendance_times_corrected' } });
    assert.deepEqual([log.oldValue.finish, log.oldValue.alsoClockedOut], [at(YESTERDAY, '16:00'), [at(YESTERDAY, '16:05')]]);
  }
});

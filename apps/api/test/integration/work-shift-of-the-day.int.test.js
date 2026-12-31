'use strict';

// Owner's main rule, 31 Dec 2026: the product is flexible. Each hospital makes its own work
// shifts with any name and any hours, and the one selected for a person for a day decides that
// day's start, finish, late, early leaving and overtime. The usual work shift is only a
// suggestion. A shorter work shift is still one full paid day. Three invented hospitals: one
// selects a work shift each day, one has fixed work shifts, one works by night.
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

const HOURS = { 'Two hours': [8, 10], Day: [9, 17], 'Saturday half': [9, 14], 'Sunday': [10, 15], Night: [20, 4] };
async function hospital(mode, usual) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Invented ' + tag, slug: 'flex-' + tag, attendanceMode: mode, weeklyOffDays: [] } });
  const orgId = org.id;
  await prisma.orgSetting.create({ data: { orgId, key: 'attendance.clockTimes', value: true } });
  const shifts = {};
  for (const [name, [startHour, endHour]] of Object.entries(HOURS)) shifts[name] = (await prisma.workShift.create({ data: { orgId, name, startHour, endHour } })).id;
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: shifts.Day } });
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const worker = await prisma.worker.create({ data: { orgId, name: 'Asha', workShiftId: usual ? shifts[usual] : null } });
  const call = async (method, url, payload) => {
    const r = await app.inject({ method, url: '/api' + url, payload, headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const at = (day, time) => new Date(Date.parse(`${day}T${time.replace('+', '')}:00+05:30`) + (time.endsWith('+') ? 86400000 : 0)).toISOString(); // "04:00+": the next morning
  const mark = (day, shift, start) => call('POST', '/attendance/bulk', { date: day, shift: 'GENERAL', reason: 'test', records: [{ workerId: worker.id, status: 'PRESENT', ...(shift ? { workShiftId: shifts[shift] } : {}), ...(start ? { startTime: at(day, start) } : {}) }] });
  const finish = (day, time) => call('POST', '/time-punch', { workerId: worker.id, date: day, shift: 'GENERAL', punchType: 'OUT', punchTime: at(day, time) });
  const day = async (key) => {
    const a = await prisma.attendance.findFirst({ where: { orgId, workerId: worker.id, date: new Date(key + 'T00:00:00Z') } });
    return { shift: a.shiftRule && a.shiftRule.name, late: a.lateByMins, early: a.earlyByMins, overtime: a.overtimeMins, status: a.status };
  };
  const month = async (more = '') => (await call('GET', '/attendance/report?from=2026-09-14&to=2026-09-20' + more)).workers.find((w) => w.worker.id === worker.id);
  return { mark, finish, day, month, shifts, call, worker, orgId, token };
}

const GOOD = { late: 0, early: 0, overtime: 0, status: 'PRESENT' };

for (const mode of ['semi', 'advanced']) {
  test(`${mode}: the same person works another work shift each day, each day judged by its own; every one is a full paid day`, { skip }, async () => {
    const h = await hospital(mode, 'Day'); // usually 9 to 5: only a suggestion
    const days = [['2026-09-14', 'Two hours', '08:00', '10:00'], ['2026-09-15', 'Day', '09:00', '17:00'], ['2026-09-16', 'Night', '20:00', '04:00+'],
      ['2026-09-19', 'Saturday half', '09:00', '14:00'], ['2026-09-20', 'Sunday', '10:00', '15:00']];
    for (const [d, shift, start, end] of days) { await h.mark(d, shift, start); await h.finish(d, end); }
    for (const [d, shift] of days) assert.deepEqual(await h.day(d), { shift, ...GOOD }, `${d} ${shift}`);
    const m = await h.month();
    assert.deepEqual([m.present, m.halfDay], [5, 0]);
    const day = await hospital(mode, 'Day'); // the same five days on the long work shift: the same paid days
    for (const [d] of days) await day.mark(d, 'Day', '09:00');
    assert.equal(m.payableDays, (await day.month()).payableDays);
  });
}

test('late, early and overtime are measured from the hours of the day\'s work shift', { skip }, async () => {
  const h = await hospital('semi', 'Day');
  await h.mark('2026-09-14', 'Two hours', '08:30'); await h.finish('2026-09-14', '09:40');
  await h.mark('2026-09-20', 'Sunday', '10:00'); await h.finish('2026-09-20', '17:00');
  assert.deepEqual(await h.day('2026-09-14'), { shift: 'Two hours', late: 30, early: 20, overtime: 0, status: 'PRESENT' });
  assert.deepEqual(await h.day('2026-09-20'), { shift: 'Sunday', late: 0, early: 0, overtime: 120, status: 'PRESENT' });
});

test('fixed work shifts: nothing is selected, the person\'s own decides; without one, the hospital\'s default', { skip }, async () => {
  const h = await hospital('semi', 'Saturday half');
  await h.mark('2026-09-14', null, '09:00'); await h.finish('2026-09-14', '14:00');
  assert.deepEqual(await h.day('2026-09-14'), { shift: 'Saturday half', ...GOOD });
  const d = await hospital('semi', null);
  await d.mark('2026-09-14', null, '09:00'); await d.finish('2026-09-14', '17:00');
  assert.deepEqual(await d.day('2026-09-14'), { shift: 'Day', ...GOOD });
});

test('the supervisor\'s page gets each work shift\'s own breaks and whether they are paid', { skip }, async () => {
  const h = await hospital('semi', 'Day');
  await prisma.workShift.update({ where: { id: h.shifts.Day }, data: { breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }], autoDeductBreaks: false } });
  const { shifts } = await h.call('GET', '/attendance/work-shifts');
  const of = (id) => shifts.find((s) => s.id === id);
  assert.deepEqual([of(h.shifts.Day).breaks.length, of(h.shifts.Day).autoDeductBreaks], [1, false]);
  assert.deepEqual([(of(h.shifts['Two hours']).breaks || []).length, of(h.shifts['Two hours']).autoDeductBreaks], [0, true]);
});

// ── The day's work shift decides everywhere (BUGS.md AA5, AA6, AA8, AA9) ──
test('a work shift corrected after the clock-out: late, early leaving and overtime follow the corrected one', { skip }, async () => {
  const h = await hospital('semi', 'Day');
  await h.mark('2026-09-19', 'Day', '09:00'); await h.finish('2026-09-19', '14:00');
  assert.deepEqual(await h.day('2026-09-19'), { shift: 'Day', late: 0, early: 180, overtime: 0, status: 'PRESENT' });
  await h.mark('2026-09-19', 'Saturday half');
  assert.deepEqual(await h.day('2026-09-19'), { shift: 'Saturday half', ...GOOD });
  // Not clocked out yet: nothing is figured before the finish is known.
  await h.mark('2026-09-20', 'Day', '10:00'); await h.mark('2026-09-20', 'Sunday');
  assert.deepEqual(await h.day('2026-09-20'), { shift: null, late: null, early: null, overtime: null, status: 'PRESENT' });
});

test('the report for one work shift shows the people who work it, with all their days', { skip }, async () => {
  const h = await hospital('semi', 'Day');
  const [night, fixed] = await Promise.all([['Bina', 'Night'], ['Chetan', 'Sunday']].map(([name, s]) => prisma.worker.create({ data: { orgId: h.orgId, name, workShiftId: h.shifts[s] } })));
  await h.mark('2026-09-14', 'Day'); await h.mark('2026-09-15', 'Night'); await h.mark('2026-09-16', 'Two hours');
  // Away on Sunday's hours: chosen for everyone, never worked by him.
  await h.call('POST', '/attendance/bulk', { date: '2026-09-17', shift: 'GENERAL', reason: 'test', records: [{ workerId: h.worker.id, status: 'ABSENT', workShiftId: h.shifts.Sunday }] });
  const all = await h.month();
  assert.equal(all.present, 3);
  const names = async (shift) => (await h.call('GET', '/attendance/report?from=2026-09-14&to=2026-09-20&workShiftId=' + h.shifts[shift])).workers.map((w) => w.worker.name).sort();
  for (const shift of ['Day', 'Night', 'Two hours']) {
    const own = await h.month('&workShiftId=' + h.shifts[shift]);
    assert.deepEqual([own.present, own.absent, own.payableDays], [all.present, all.absent, all.payableDays], shift);
    const csv = (await app.inject({ url: '/api/attendance/report/csv?from=2026-09-14&to=2026-09-20&workShiftId=' + h.shifts[shift], headers: { authorization: `Bearer ${h.token}` } })).body.split('\n').find((l) => l.startsWith('Asha')).split(',');
    assert.deepEqual([Number(csv[6]), Number(csv[11])], [all.present, all.payableDays], shift + ' CSV');
  }
  assert.deepEqual(await names('Night'), ['Asha', night.name]);
  assert.deepEqual(await names('Sunday'), [fixed.name], 'Asha never works it');
  const pick = await h.call('GET', '/attendance/report/workers?from=2026-09-14&to=2026-09-20&workShiftId=' + h.shifts['Two hours']);
  assert.deepEqual(pick.workers.map((w) => w.name), ['Asha']);
  const other = await hospital('semi', 'Day');
  const res = await app.inject({ url: '/api/attendance/report?from=2026-09-14&to=2026-09-20&workShiftId=' + h.shifts.Day, headers: { authorization: `Bearer ${other.token}` } });
  assert.ok(res.statusCode >= 400, 'another hospital\'s work shift is refused');
});

test('a finish asked for later: each person\'s own work shift gives the time that is suggested', { skip }, async () => {
  const h = await hospital('semi', 'Day');
  const bina = await prisma.worker.create({ data: { orgId: h.orgId, name: 'Bina', workShiftId: h.shifts.Day } });
  const d = '2026-09-14', end = (t) => new Date(`${d}T${t}:00+05:30`).toISOString();
  await h.mark(d, 'Two hours', '08:00');
  await h.call('POST', '/attendance/bulk', { date: d, shift: 'GENERAL', records: [{ workerId: bina.id, status: 'PRESENT', workShiftId: h.shifts['Saturday half'], startTime: end('09:00') }] });
  const res = await app.inject({ method: 'POST', url: '/api/time-punch/bulk', headers: { authorization: `Bearer ${h.token}` }, payload: { date: d, shift: 'GENERAL', punchType: 'OUT', workerIds: [h.worker.id, bina.id] } });
  assert.equal(res.json().code, 'FINISH_TIME_NEEDED');
  assert.deepEqual(res.json().shiftEnds, { [h.worker.id]: end('10:00'), [bina.id]: end('14:00') });
  const sup = await prisma.user.create({ data: { orgId: h.orgId, name: 'Sup', role: 'SUPERVISOR', email: `sup-${crypto.randomUUID()}@example.invalid`, passwordHash: 'x' } });
  const floor = await prisma.location.create({ data: { orgId: h.orgId, name: 'Floor', type: 'FLOOR', qrCode: crypto.randomBytes(5).toString('hex').toUpperCase() } });
  await prisma.dutyRoster.create({ data: { orgId: h.orgId, date: new Date(d + 'T00:00:00Z'), shift: 'GENERAL', locationId: floor.id, supervisorId: sup.id, workers: { create: [{ workerId: h.worker.id }, { workerId: bina.id }] } } });
  const open = await h.call('GET', `/time-punch/status?date=${d}&shift=GENERAL&open=1`);
  assert.deepEqual(Object.fromEntries(open.workers.map((w) => [w.name, w.shiftEnd])), { Asha: end('10:00'), Bina: end('14:00') });
});

test('a supervisor\'s rounds not done are judged by the work shift of that day, not her usual one', { skip }, async (t) => {
  const h = await hospital('semi', 'Day'); // Asha's name for the staff record is only a name: here she is the supervisor
  const sup = await prisma.user.create({ data: { orgId: h.orgId, name: 'Sup', role: 'SUPERVISOR', email: `sup-${crypto.randomUUID()}@example.invalid`, passwordHash: 'x' } });
  await prisma.worker.update({ where: { id: h.worker.id }, data: { type: 'SUPERVISOR', linkedUserId: sup.id } });
  for (const [shift, startHour, endHour] of [['MORNING', 6, 12], ['EVENING', 18, 22]]) await prisma.shiftConfig.create({ data: { orgId: h.orgId, shift, startHour, startMin: 0, endHour, endMin: 0 } });
  const qr = () => crypto.randomBytes(5).toString('hex').toUpperCase();
  const floor = await prisma.location.create({ data: { orgId: h.orgId, name: 'Floor', type: 'FLOOR', qrCode: qr() } });
  const room = await prisma.location.create({ data: { orgId: h.orgId, name: 'Ward', type: 'ROOM', parentId: floor.id, qrCode: qr() } });
  await prisma.cleaningSchedule.create({ data: { orgId: h.orgId, locationId: room.id, frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] } });
  for (const d of ['2026-09-14', '2026-09-15']) await prisma.dutyRoster.create({ data: { orgId: h.orgId, date: new Date(d + 'T00:00:00Z'), shift: 'GENERAL', locationId: floor.id, supervisorId: sup.id } });
  await h.mark('2026-09-14', 'Day'); await h.mark('2026-09-15', 'Night');
  const rounds = async () => {
    const { days } = await h.call('GET', `/employee360/${sup.id}/days?type=supervisor&from=2026-09-14&to=2026-09-15`);
    return ['2026-09-14', '2026-09-15'].map((d) => days.find((x) => x.date === d).notDone.map((r) => r.round));
  };
  // Days before the rule began carry the hospital's default, which nobody chose: they stay as they were.
  assert.deepEqual(await rounds(), [['MORNING'], ['MORNING']]);
  const { rules } = require('../../src/services/employee-days');
  const from = rules.dayShiftFrom;
  t.after(() => { rules.dayShiftFrom = from; });
  rules.dayShiftFrom = '2026-09-14';
  assert.deepEqual(await rounds(), [['MORNING'], ['EVENING']]);
});

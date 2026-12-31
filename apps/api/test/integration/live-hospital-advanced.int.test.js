'use strict';

// A hospital that already worked in attendance mode Advanced before clock times arrived (31 Dec
// 2026): its supervisors mark workers with a photo; Punch OUT or a break is pressed for a few. Each
// photo has always left a clock-in in the background, so months of days have an open clock-in
// that no screen shows. The first Save on the new version must not refigure those days, clock
// anybody in or ask for times, until the admin switches "Keep start and finish times" on.
//
// Needs a disposable, migrated PostgreSQL database: INTEGRATION_DATABASE_URL=postgresql://...
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const DAY = 86400000;
const india = (ago = 0) => new Date(Date.now() + 330 * 60000 - ago * DAY).toISOString().slice(0, 10);
const midnight = (d) => new Date(d + 'T00:00:00Z');
let prisma, app, h;
const call = (token, method, url, payload) => app.inject({ method, url: '/api/' + url, payload, headers: { authorization: `Bearer ${token}` } });
const oldDays = (workerId) => prisma.attendance.findMany({ where: { workerId, date: { lt: midnight(india()) } }, orderBy: { date: 'asc' } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Invented Advanced', slug: 'advanced-' + tag, attendanceMode: 'advanced', weeklyOffDays: [] } });
  const orgId = org.id;
  const shift = await prisma.workShift.create({ data: { orgId, name: '9AM TO 5PM', startHour: 9, endHour: 17 } });
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: shift.id } });
  const mk = (role) => prisma.user.create({ data: { orgId, name: role, role, email: `${role}-${tag}@example.invalid`.toLowerCase(), passwordHash: 'x' } });
  const admin = await mk('ADMIN'), sup = await mk('SUPERVISOR');
  const workers = [];
  for (const name of ['Asha', 'Ravi']) {
    const w = await prisma.worker.create({ data: { orgId, name, workShiftId: shift.id } });
    workers.push(w);
    for (let ago = 1; ago <= 9; ago++) { // as the old version leaves a day: a mark, a photo's clock-in, no times on the mark
      const date = midnight(india(ago));
      await prisma.attendance.create({ data: { orgId, workerId: w.id, markedById: sup.id, date, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor', workShiftId: shift.id } });
      await prisma.timePunch.create({ data: { orgId, workerId: w.id, markedById: sup.id, date, shift: 'GENERAL', punchType: 'IN', source: 'supervisor', punchTime: new Date(date.getTime() + 3.7 * 3600000), note: 'Auto punch-in from attendance photo' } });
    }
  }
  const sign = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  h = { orgId, admin: sign(admin), adminUser: admin, sup: sign(sup), workers };
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});
after(async () => { if (skip) return; await app.close(); await prisma.$disconnect(); });

test('the first Save on the new version: the mark is saved, nobody is clocked in, no old day changes', { skip }, async () => {
  const [asha] = h.workers;
  assert.equal((await call(h.sup, 'GET', 'auth/me')).json().org.clockTimes, false, 'the page asks nothing about times');
  const before = await oldDays(asha.id);
  const res = await call(h.sup, 'POST', 'attendance/bulk', { date: india(), shift: 'GENERAL', records: [{ workerId: asha.id, status: 'PRESENT' }] });
  assert.equal(res.statusCode, 200, res.body);
  const today = await prisma.attendance.findFirst({ where: { workerId: asha.id, date: midnight(india()) } });
  assert.deepEqual([today.status, today.firstIn, today.lastOut, today.totalWorkMins], ['PRESENT', null, null, null]);
  assert.equal(await prisma.timePunch.count({ where: { workerId: asha.id, date: midnight(india()) } }), 0);
  assert.deepEqual(await oldDays(asha.id), before, 'every old day is byte for byte as it was');
});

test('Punch IN by hand still works and leaves the old days alone', { skip }, async () => {
  const [, ravi] = h.workers;
  const before = await oldDays(ravi.id);
  const res = await call(h.sup, 'POST', 'time-punch', { workerId: ravi.id, date: india(), shift: 'GENERAL', punchType: 'IN' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await oldDays(ravi.id), before);
});

test('the admin switches clock times on: from then on people are clocked in, and the days before are still not touched or asked about', { skip }, async () => {
  const [asha] = h.workers;
  await prisma.orgSetting.create({ data: { orgId: h.orgId, key: 'attendance.clockTimes', value: true } });
  await prisma.attendance.deleteMany({ where: { workerId: asha.id, date: midnight(india()) } });
  const before = await oldDays(asha.id);
  assert.equal((await call(h.sup, 'GET', 'auth/me')).json().org.clockTimes, true);
  const res = await call(h.sup, 'POST', 'attendance/bulk', { date: india(), shift: 'GENERAL', records: [{ workerId: asha.id, status: 'PRESENT' }] });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok((await prisma.attendance.findFirst({ where: { workerId: asha.id, date: midnight(india()) } })).firstIn);
  assert.deepEqual(await oldDays(asha.id), before);
  const place = await prisma.location.create({ data: { orgId: h.orgId, name: 'Floor 1', type: 'FLOOR', qrCode: 'LIVE' + crypto.randomUUID().slice(0, 6).toUpperCase() } });
  await prisma.dutyRoster.create({ data: { orgId: h.orgId, date: midnight(india(1)), shift: 'GENERAL', locationId: place.id, supervisorId: h.adminUser.id, workers: { create: [{ workerId: asha.id }] } } });
  const open = (await call(h.sup, 'GET', `time-punch/status?date=${india(1)}&shift=GENERAL&open=1`)).json();
  assert.deepEqual(open.workers, [], 'yesterday\'s photo clock-in was never shown: nobody is asked for a finish time');
});

// ── What ten reviewers with this hospital's set-up found (31 Dec 2026) ──
const save = (token, records, more = {}) => call(token, 'POST', 'attendance/bulk', { date: india(), shift: 'GENERAL', records, ...more });
const person = (name) => prisma.worker.create({ data: { orgId: h.orgId, name } });
const mark = (w) => prisma.attendance.findMany({ where: { workerId: w.id, date: midnight(india()) } });
const qrMark = (floor, workerId) => {
  const b = '----x' + crypto.randomUUID(), f = (k, v) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  return app.inject({ method: 'POST', url: '/api/public/attendance/mark', payload: f('locationCode', floor.qrCode) + f('workerId', workerId) + f('status', 'PRESENT') + `--${b}--\r\n`, headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
};
const second = async () => {
  const u = await prisma.user.create({ data: { orgId: h.orgId, name: 'Meena', role: 'SUPERVISOR', email: `meena-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x' } });
  return { ...u, token: require('jsonwebtoken').sign({ userId: u.id, orgId: h.orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
};

test('the answer of her first Save was lost: her own second Save corrects it, with no reason asked', { skip }, async () => {
  const w = await person('Lost answer');
  await save(h.sup, [{ workerId: w.id, status: 'PRESENT', was: null }]);
  const res = await save(h.sup, [{ workerId: w.id, status: 'ABSENT', was: null }]);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().kept, (await mark(w))[0].status], [[], 'ABSENT']);
});

test('two supervisors: the same mark is no conflict and still takes a photo; a different one is kept and named', { skip }, async () => {
  const w = await person('Shared'), other = await second();
  await save(h.sup, [{ workerId: w.id, status: 'PRESENT', note: 'No-selfie reason: phone broken', was: null }]);
  const same = (await save(other.token, [{ workerId: w.id, status: 'PRESENT', was: null }])).json();
  assert.deepEqual([same.kept.length, !!same.attendanceIdsByWorker[w.id]], [0, true], 'she gets the row to send her photo to');
  assert.match((await mark(w))[0].note, /phone broken/, 'the first supervisor\'s mark stays');
  const conflict = (await save(other.token, [{ workerId: w.id, status: 'ABSENT', was: null }])).json();
  assert.deepEqual([conflict.kept.length, (await mark(w))[0].status], [1, 'PRESENT']);
});

test('a mark of the admin is shown as locked on her list, and one day stays one row whatever round the admin chose', { skip }, async () => {
  const w = await person('By admin');
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: w.id, markedById: h.adminUser.id, source: 'admin', date: midnight(india()), shift: 'MORNING', status: 'ABSENT' } });
  const row = (await call(h.sup, 'GET', 'attendance?date=' + india())).json().records.find(r => r.worker.id === w.id);
  assert.equal(row.adminLocked, true);
  const res = (await save(h.sup, [{ workerId: w.id, status: 'PRESENT', was: null }])).json();
  assert.deepEqual([res.kept.length, (await mark(w)).map(a => a.status)], [1, ['ABSENT']], 'no second row beside the admin\'s');
});

test('the admin changes Present to Absent without times: no hours are made up from the photo\'s clock-in', { skip }, async () => {
  await prisma.orgSetting.deleteMany({ where: { orgId: h.orgId, key: 'attendance.clockTimes' } });
  const w = await person('Sent home');
  await save(h.sup, [{ workerId: w.id, status: 'PRESENT' }]);
  await prisma.timePunch.create({ data: { orgId: h.orgId, workerId: w.id, markedById: h.adminUser.id, date: midnight(india()), shift: 'GENERAL', punchType: 'IN', punchTime: new Date(), note: 'Auto punch-in from attendance photo' } });
  const res = await call(h.admin, 'POST', 'attendance/admin-edit-full', { workerId: w.id, date: india(), currentShift: 'GENERAL', targetShift: 'GENERAL', status: 'ABSENT', editReason: 'went home at once' });
  assert.equal(res.statusCode, 200, res.body);
  const [a] = await mark(w);
  assert.deepEqual([a.status, a.firstIn, a.lastOut, a.totalWorkMins], ['ABSENT', null, null, null]);
});

test('the monthly CSV is the file this hospital always had', { skip }, async () => {
  const csv = (await call(h.admin, 'GET', `attendance/report/csv?from=${india(9)}&to=${india()}`)).body;
  assert.equal(csv.replace(/^\uFEFF/, '').split(/\r?\n/)[0], 'Worker Name,Employee ID,Type,Total Days,Working Days,Sundays+Holidays,Present,Absent,Leave,Half Day,Unmarked,Payable Days,Attendance %');
});

test('the floor QR page: a mark a supervisor made is never changed by it; the admin can switch the page off', { skip }, async () => {
  const w = await person('Decided'), free = await person('Free');
  await save(h.sup, [{ workerId: w.id, status: 'ABSENT' }]);
  const floor = await prisma.location.create({ data: { orgId: h.orgId, name: 'Floor 9', type: 'FLOOR', qrCode: 'QR' + crypto.randomUUID().slice(0, 8).toUpperCase() } });
  const send = (workerId) => qrMark(floor, workerId);
  const answer = await send(w.id);
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.json().status, 'ABSENT', 'the page can say what is saved, not "Present"');
  assert.deepEqual((await mark(w)).map(a => [a.status, a.source]), [['ABSENT', 'supervisor']]);
  assert.equal((await send(free.id)).json().success, true, 'on, as it was: an unmarked person can be marked');
  await prisma.orgSetting.create({ data: { orgId: h.orgId, key: 'attendance.workerQr', value: false } });
  assert.equal((await send(free.id)).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/public/attendance/workers?locationCode=' + floor.qrCode })).statusCode, 403);
});

// ── The second review (31 Dec 2026) ──
test('her list had switched to the round the admin chose: her correction still changes the one mark of the day', { skip }, async () => {
  const w = await person('Same row'), locked = await person('Locked row');
  await save(h.sup, [{ workerId: w.id, status: 'PRESENT', was: null }]);
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: locked.id, markedById: h.adminUser.id, source: 'admin', date: midnight(india()), shift: 'GENERAL', status: 'ABSENT' } });
  const res = await save(h.sup, [{ workerId: w.id, status: 'ABSENT', was: 'PRESENT' }, { workerId: locked.id, status: 'PRESENT', was: null }], { shift: 'MORNING', reason: 'went home' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual((await mark(w)).map(a => [a.shift, a.status]), [['GENERAL', 'ABSENT']]);
  assert.deepEqual([(await mark(locked)).map(a => a.status), res.json().kept.map(k => k.workerId)], [['ABSENT'], [locked.id]]);
});

test('she changes only the half of a mark the admin set, which her list showed: it is named as kept, not reported as saved', { skip }, async () => {
  const w = await person('Half');
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: w.id, markedById: h.adminUser.id, source: 'admin', date: midnight(india()), shift: 'GENERAL', status: 'HALF_DAY', halfDayType: 'FIRST_HALF' } });
  const res = (await save(h.sup, [{ workerId: w.id, status: 'HALF_DAY', halfDayType: 'SECOND_HALF', was: 'HALF_DAY' }])).json();
  assert.deepEqual([res.kept.map(k => [k.workerId, k.locked]), (await mark(w))[0].halfDayType], [[[w.id, true]], 'FIRST_HALF']);
});

test('the admin corrects the work shift of a day that has a real clock-in and clock-out: the day is worked out again, as always', { skip }, async () => {
  const w = await person('Real times');
  await save(h.sup, [{ workerId: w.id, status: 'PRESENT' }]);
  const at = (hh) => new Date(midnight(india()).getTime() - 330 * 60000 - DAY + hh * 3600000); // yesterday, India time
  const date = midnight(india(1));
  await prisma.attendance.create({ data: { orgId: h.orgId, workerId: w.id, markedById: h.adminUser.id, date, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  for (const [punchType, hh] of [['IN', 12], ['OUT', 20]]) await prisma.timePunch.create({ data: { orgId: h.orgId, workerId: w.id, markedById: h.adminUser.id, date, shift: 'GENERAL', punchType, punchTime: at(hh) } });
  const late = await prisma.workShift.create({ data: { orgId: h.orgId, name: '12 to 8', startHour: 12, endHour: 20 } });
  const res = await call(h.admin, 'POST', 'attendance/admin-edit-full', { workerId: w.id, date: india(1), currentShift: 'GENERAL', targetShift: 'GENERAL', status: 'PRESENT', workShiftId: late.id, editReason: 'right shift' });
  assert.equal(res.statusCode, 200, res.body);
  const a = await prisma.attendance.findFirst({ where: { workerId: w.id, date } });
  assert.deepEqual([a.workShiftId, a.totalWorkMins, a.lateByMins || 0], [late.id, 480, 0]);
});

test('clock times kept: a clock-in made before the Save, or by the floor QR, also shows on the mark, so the day can be closed', { skip }, async () => {
  await prisma.orgSetting.deleteMany({ where: { orgId: h.orgId, key: { in: ['attendance.clockTimes', 'attendance.workerQr'] } } });
  await prisma.orgSetting.create({ data: { orgId: h.orgId, key: 'attendance.clockTimes', value: true } });
  const first = await person('Clocked first'), qr = await person('By QR');
  assert.equal((await call(h.sup, 'POST', 'time-punch', { workerId: first.id, date: india(), shift: 'GENERAL', punchType: 'IN' })).statusCode, 200);
  await save(h.sup, [{ workerId: first.id, status: 'PRESENT', was: null }]);
  const punch = await prisma.timePunch.findFirst({ where: { workerId: first.id } });
  assert.deepEqual((await mark(first))[0].firstIn, punch.punchTime);
  const floor = await prisma.location.create({ data: { orgId: h.orgId, name: 'Floor 8', type: 'FLOOR', qrCode: 'QT' + crypto.randomUUID().slice(0, 8).toUpperCase() } });
  assert.equal((await qrMark(floor, qr.id)).statusCode, 200);
  assert.ok((await mark(qr))[0].firstIn);
  await prisma.orgSetting.deleteMany({ where: { orgId: h.orgId, key: 'attendance.clockTimes' } });
});

test('she moves to another floor: its empty list offers the people of the floor she was on; not to another supervisor', { skip }, async () => {
  const [asha] = h.workers, other = await second();
  const place = (name) => prisma.location.create({ data: { orgId: h.orgId, name, type: 'FLOOR', qrCode: 'FL' + crypto.randomUUID().slice(0, 8).toUpperCase() } });
  const one = await place('First'), two = await place('Second');
  const supId = JSON.parse(Buffer.from(h.sup.split('.')[1], 'base64url')).userId;
  await prisma.dutyRoster.create({ data: { orgId: h.orgId, date: midnight(india()), shift: 'GENERAL', locationId: one.id, supervisorId: supId, workers: { create: [{ workerId: asha.id }] } } });
  const ask = async (token) => (await call(token, 'GET', `duty-roster/suggested-workers?locationId=${two.id}&date=${india()}`)).json().fromFloor;
  assert.deepEqual(await ask(h.sup), { name: 'First', workerIds: [asha.id] });
  assert.equal(await ask(other.token), undefined);
});


test('a break is ended and she is clocked out after a short time: the mark she was given stays Present, with no half day', { skip }, async () => {
  const lunch = await prisma.workShift.create({ data: { orgId: h.orgId, name: '8AM TO 4PM', startHour: 8, endHour: 16, breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 45 }] } });
  const tara = await prisma.worker.create({ data: { orgId: h.orgId, name: 'Tara', workShiftId: lunch.id } });
  const saved = await call(h.sup, 'POST', 'attendance/bulk', { date: india(), shift: 'GENERAL', records: [{ workerId: tara.id, status: 'PRESENT' }] });
  assert.equal(saved.statusCode, 200, saved.body);
  await prisma.timePunch.create({ data: { orgId: h.orgId, workerId: tara.id, date: midnight(india()), shift: 'GENERAL', punchType: 'IN', source: 'supervisor', punchTime: new Date(Date.now() - 60000), note: 'Auto punch-in from attendance photo' } });
  const mark = () => prisma.attendance.findMany({ where: { workerId: tara.id }, select: { status: true, halfDayType: true, source: true } });
  for (const action of ['start', 'end']) {
    const r = await call(h.sup, 'POST', 'time-punch/break', { date: india(), shift: 'GENERAL', breakName: 'Lunch', action, workerIds: [tara.id] });
    assert.equal(r.statusCode, 200, r.body);
  }
  assert.deepEqual(await mark(), [{ status: 'PRESENT', halfDayType: null, source: 'supervisor' }]);
  const out = await call(h.sup, 'POST', 'time-punch', { workerId: tara.id, date: india(), shift: 'GENERAL', punchType: 'OUT', punchTime: new Date().toISOString() });
  assert.equal(out.statusCode, 200, out.body);
  assert.deepEqual(await mark(), [{ status: 'PRESENT', halfDayType: null, source: 'supervisor' }]);
  const report = (await call(h.admin, 'GET', `attendance/report?from=${india()}&to=${india()}`)).json().workers.find((w) => w.worker.id === tara.id);
  assert.deepEqual([report.present, report.halfDay], [1, 0]);
});

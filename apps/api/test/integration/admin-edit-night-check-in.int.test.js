'use strict';

// Bug N2: the admin's full attendance edit put a night worker's after-midnight check-in on the
// wrong day. For the night of 16 Sep (work shift 22:00-06:00), a check-in typed as 00:30 was saved
// at 00:30 on 16 Sep, the morning BEFORE the night, with the check-out at 06:00 that same morning:
// the worker showed as not late and 24 hours early. It belongs to 00:30 on 17 Sep.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = '2026-09-16'; // the night of 16 → 17 Sep 2026
const ist = (s) => new Date(s + '+05:30').toISOString();

let prisma, app, orgId, adminId, token, otherToken, shifts, w;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Night Edit Hospital', slug: `night-edit-${tag}`, attendanceMode: 'semi' } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `night-edit-${tag}@example.invalid`, passwordHash: 'x' } });
  adminId = admin.id;
  const ws = (name, startHour, endHour) => prisma.workShift.create({ data: { orgId, name: `${name} ${tag}`, startHour, endHour } });
  shifts = { night: await ws('Night', 22, 6), day: await ws('Day', 9, 17), early: await ws('Early', 0, 6), allDay: await ws('24 hours', 8, 8) };
  // Without a work shift the Night round's times are used (20:00-06:00, as at the live hospital).
  await prisma.shiftConfig.create({ data: { orgId, shift: 'NIGHT', startHour: 20, endHour: 6 } });
  const worker = (name, shift) => prisma.worker.create({ data: { orgId, name, workShiftId: shift ? shift.id : null } });
  w = {
    late: await worker('Asha', shifts.night),
    beforeMidnight: await worker('Ravi', shifts.night),
    atMidnight: await worker('Meena', shifts.night),
    day: await worker('Sunil', shifts.day),
    early: await worker('Kavya', shifts.early),
    round: await worker('Imran', null),
    wall: await worker('Lata', shifts.night),
    qr: await worker('Farah', shifts.night),
    stored: await worker('Gopal', shifts.night),
    allDay: await worker('Deepa', shifts.allDay)
  };
  token = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `night-edit-other-${tag}`, attendanceMode: 'semi' } });
  const otherAdmin = await prisma.user.create({ data: { orgId: other.id, name: 'Other Admin', role: 'ADMIN', email: `night-edit-other-${tag}@example.invalid`, passwordHash: 'x' } });
  otherToken = jwt.sign({ userId: otherAdmin.id, orgId: other.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

// What the admin attendance page sends when the times are changed (it always sends the work shift).
const edit = (worker, checkInTime, checkOutTime, extra, bearer) => app.inject({
  method: 'POST', url: '/api/attendance/admin-edit-full', headers: { authorization: `Bearer ${bearer || token}` },
  payload: {
    workerId: worker.id, date: DAY, targetShift: 'GENERAL', status: 'PRESENT', workShiftId: worker.workShiftId,
    checkInTime, checkOutTime, editReason: 'night correction', ...extra
  }
});

const punches = async (worker) => (await prisma.timePunch.findMany({
  where: { orgId: worker.orgId, workerId: worker.id, isAutoBreak: false },
  orderBy: { punchTime: 'asc' },
  select: { punchType: true, punchTime: true, date: true }
})).map((p) => [p.punchType, p.punchTime.toISOString(), p.date.toISOString().slice(0, 10)]);

// A row as an earlier mark left it: the attendance plus one IN punch at its real time.
const seed = async (worker, date, inAt, source) => {
  const d = new Date(date + 'T00:00:00Z');
  await prisma.attendance.create({ data: { orgId, workerId: worker.id, markedById: adminId, date: d, shift: 'GENERAL', status: 'PRESENT', source, workShiftId: worker.workShiftId } });
  await prisma.timePunch.create({ data: { orgId, workerId: worker.id, punchTime: new Date(inAt), punchType: 'IN', date: d, shift: 'GENERAL', source, workShiftId: worker.workShiftId } });
};

test('N2: a 00:30 check-in in a 22:00-06:00 night shift is saved on the morning after', { skip }, async () => {
  const res = await edit(w.late, '00:30', '06:00');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await punches(w.late), [
    ['IN', ist('2026-09-17T00:30:00'), DAY],
    ['OUT', ist('2026-09-17T06:00:00'), DAY]
  ], 'both times on the morning of 17 Sep, filed under the night of 16 Sep');
  const a = res.json().attendance;
  assert.equal(a.lateByMins, 150, 'late by 2 h 30 min after the 22:00 start');
  assert.equal(a.earlyByMins, 0);
});

test('N2: around midnight: 23:55 stays on the evening, 00:00 is the morning after', { skip }, async () => {
  assert.equal((await edit(w.beforeMidnight, '23:55', '06:00')).statusCode, 200);
  assert.deepEqual(await punches(w.beforeMidnight), [
    ['IN', ist('2026-09-16T23:55:00'), DAY],
    ['OUT', ist('2026-09-17T06:00:00'), DAY]
  ]);
  assert.equal((await edit(w.atMidnight, '00:00', '06:00')).statusCode, 200);
  assert.deepEqual(await punches(w.atMidnight), [
    ['IN', ist('2026-09-17T00:00:00'), DAY],
    ['OUT', ist('2026-09-17T06:00:00'), DAY]
  ]);
});

test('N2: day shifts are unchanged, also a shift that starts at midnight (00:00-06:00)', { skip }, async () => {
  assert.equal((await edit(w.day, '09:05', '17:00')).statusCode, 200);
  assert.deepEqual(await punches(w.day), [
    ['IN', ist('2026-09-16T09:05:00'), DAY],
    ['OUT', ist('2026-09-16T17:00:00'), DAY]
  ]);
  assert.equal((await edit(w.early, '00:30', '06:00')).statusCode, 200);
  assert.deepEqual(await punches(w.early), [
    ['IN', ist('2026-09-16T00:30:00'), DAY],
    ['OUT', ist('2026-09-16T06:00:00'), DAY]
  ]);
});

test('N2: without a work shift the Night round (20:00-06:00) decides: 01:00 is the morning after', { skip }, async () => {
  const res = await edit(w.round, '01:00', '06:00', { targetShift: 'NIGHT', workShiftId: null });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await punches(w.round), [
    ['IN', ist('2026-09-17T01:00:00'), DAY],
    ['OUT', ist('2026-09-17T06:00:00'), DAY]
  ]);
});

test('N2: a row the worker QR filed under the calendar date keeps its check-in day', { skip }, async () => {
  // A late night worker scans the QR at 00:30 on 17 Sep: the mark is filed under 17 Sep at its real time.
  const QR_DAY = '2026-09-17';
  await seed(w.qr, QR_DAY, ist('2026-09-17T00:30:47'), 'self');
  // Next morning the admin adds the missing check-out; the page sends the loaded 00:30 again.
  assert.equal((await edit(w.qr, '00:30', '06:00', { date: QR_DAY })).statusCode, 200);
  assert.deepEqual(await punches(w.qr), [
    ['IN', ist('2026-09-17T00:30:00'), QR_DAY],
    ['OUT', ist('2026-09-17T06:00:00'), QR_DAY]
  ], 'not moved to 18 Sep, inside the next night');
  // Correcting the check-in keeps that day too.
  assert.equal((await edit(w.qr, '00:20', '06:00', { date: QR_DAY })).statusCode, 200);
  assert.deepEqual(await punches(w.qr), [
    ['IN', ist('2026-09-17T00:20:00'), QR_DAY],
    ['OUT', ist('2026-09-17T06:00:00'), QR_DAY]
  ]);
});

test('N2: a night row with a check-in stored before midnight: a corrected 00:30 goes on the morning after', { skip }, async () => {
  await seed(w.stored, DAY, ist('2026-09-16T22:05:00'), 'supervisor');
  assert.equal((await edit(w.stored, '00:30', '06:00')).statusCode, 200);
  assert.deepEqual(await punches(w.stored), [
    ['IN', ist('2026-09-17T00:30:00'), DAY],
    ['OUT', ist('2026-09-17T06:00:00'), DAY]
  ]);
});

test('N2: a 24-hour shift (08:00-08:00): a 07:50 check-in is an early arrival on the row\'s date', { skip }, async () => {
  const res = await edit(w.allDay, '07:50', '07:45');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await punches(w.allDay), [
    ['IN', ist('2026-09-16T07:50:00'), DAY],
    ['OUT', ist('2026-09-17T07:45:00'), DAY]
  ]);
});

test('another hospital\'s admin cannot edit this hospital\'s worker', { skip }, async () => {
  const res = await edit(w.wall, '00:30', '06:00', { workShiftId: null }, otherToken);
  assert.equal(res.statusCode, 404, res.body);
  assert.deepEqual(await punches(w.wall), []);
});

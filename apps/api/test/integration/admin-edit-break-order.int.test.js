'use strict';

// Bug A28a: the admin's full attendance edit filed the Tea box before the Lunch box, and a time
// not after the punch before it moves to the next day. A day with "Lunch Break" 13:00-13:30 and a
// later "Tea Break" 16:00-16:10 (the edit box keeps those two names in their own boxes) was saved
// with lunch and check-out on the NEXT day.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = '2026-09-16';
const NEXT = '2026-09-17';
const ist = (s) => new Date(s + '+05:30').toISOString();

let prisma, app, token, otherToken, w;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Break Order Hospital', slug: `break-order-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `break-order-${tag}@example.invalid`, passwordHash: 'x' } });
  const ws = (name, startHour, endHour) => prisma.workShift.create({ data: { orgId, name: `${name} ${tag}`, startHour, endHour } });
  const day = await ws('Day', 9, 18);
  const night = await ws('Night', 22, 6);
  const worker = (name, shift) => prisma.worker.create({ data: { orgId, name, workShiftId: shift.id } });
  w = {
    teaLater: await worker('Asha', day),
    usual: await worker('Ravi', day),
    nightTeaLater: await worker('Meena', night),
    wall: await worker('Lata', day)
  };
  token = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `break-order-other-${tag}`, attendanceMode: 'semi' } });
  const otherAdmin = await prisma.user.create({ data: { orgId: other.id, name: 'Other Admin', role: 'ADMIN', email: `break-order-other-${tag}@example.invalid`, passwordHash: 'x' } });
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

// What the admin attendance page sends when the times are changed.
const edit = (worker, times, bearer, date = DAY) => app.inject({
  method: 'POST', url: '/api/attendance/admin-edit-full', headers: { authorization: `Bearer ${bearer || token}` },
  payload: { workerId: worker.id, date, targetShift: 'GENERAL', status: 'PRESENT', workShiftId: worker.workShiftId, editReason: 'correction', ...times }
});

const punches = async (worker) => (await prisma.timePunch.findMany({
  where: { orgId: worker.orgId, workerId: worker.id, isAutoBreak: false },
  orderBy: { punchTime: 'asc' },
  select: { punchType: true, punchTime: true, date: true, note: true }
})).map((p) => [p.punchType, p.punchTime.toISOString(), p.note]);

test('A28a: a Tea Break later than the Lunch Break stays on the same day', { skip }, async () => {
  const res = await edit(w.teaLater, {
    checkInTime: '09:00', checkOutTime: '18:00',
    teaBreakStart: '16:00', teaBreakEnd: '16:10', lunchBreakStart: '13:00', lunchBreakEnd: '13:30'
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await punches(w.teaLater), [
    ['IN', ist(`${DAY}T09:00:00`), null],
    ['OUT', ist(`${DAY}T13:00:00`), 'Lunch Break'],
    ['IN', ist(`${DAY}T13:30:00`), 'Lunch Break'],
    ['OUT', ist(`${DAY}T16:00:00`), 'Tea Break'],
    ['IN', ist(`${DAY}T16:10:00`), 'Tea Break'],
    ['OUT', ist(`${DAY}T18:00:00`), null]
  ]);
  const a = res.json().attendance;
  assert.equal(a.earlyByMins, 0, 'checked out at the shift end, not a day later');
});

test('A28a: the usual order (tea, then lunch) is saved as before', { skip }, async () => {
  const res = await edit(w.usual, {
    checkInTime: '09:00', checkOutTime: '18:00',
    teaBreakStart: '11:00', teaBreakEnd: '11:15', lunchBreakStart: '13:00', lunchBreakEnd: '13:30'
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await punches(w.usual), [
    ['IN', ist(`${DAY}T09:00:00`), null],
    ['OUT', ist(`${DAY}T11:00:00`), 'Tea Break'],
    ['IN', ist(`${DAY}T11:15:00`), 'Tea Break'],
    ['OUT', ist(`${DAY}T13:00:00`), 'Lunch Break'],
    ['IN', ist(`${DAY}T13:30:00`), 'Lunch Break'],
    ['OUT', ist(`${DAY}T18:00:00`), null]
  ]);
});

test('A28a: a night shift orders the breaks from the check-in, across midnight', { skip }, async () => {
  // 22:00-06:00: lunch 23:30 before midnight, tea 03:00 after it.
  const res = await edit(w.nightTeaLater, {
    checkInTime: '22:00', checkOutTime: '06:00',
    teaBreakStart: '03:00', teaBreakEnd: '03:15', lunchBreakStart: '23:30', lunchBreakEnd: '23:59'
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await punches(w.nightTeaLater), [
    ['IN', ist(`${DAY}T22:00:00`), null],
    ['OUT', ist(`${DAY}T23:30:00`), 'Lunch Break'],
    ['IN', ist(`${DAY}T23:59:00`), 'Lunch Break'],
    ['OUT', ist(`${NEXT}T03:00:00`), 'Tea Break'],
    ['IN', ist(`${NEXT}T03:15:00`), 'Tea Break'],
    ['OUT', ist(`${NEXT}T06:00:00`), null]
  ]);
});

test('another hospital\'s admin cannot edit this hospital\'s worker', { skip }, async () => {
  const res = await edit(w.wall, { checkInTime: '09:00', checkOutTime: '18:00', workShiftId: null }, otherToken);
  assert.equal(res.statusCode, 404, res.body);
  assert.deepEqual(await punches(w.wall), []);
});

'use strict';

// BUGS.md R1: the dashboard's "today" figures included yesterday. Attendance, rosters and
// time punches have date-only columns (@db.Date) holding UTC midnight of the India date, but
// analytics compared them with India midnight (istDayStart), which is 18:30 UTC the day
// before, so the database read it as yesterday's date:
//   - "Attendance Today" and "Clocked In" showed yesterday's marks and punches;
//   - "Floor Coverage Today" and the supervisor list added yesterday's rosters;
//   - Analytics floor presence added the day before the chosen start date;
//   - GET /analytics/supervisors counted the day before `from` and left out `to`.
//
//   Yesterday (16 Sep): Floor 1 roster (Asha, Bala); Asha PRESENT, Bala ABSENT, supervisor
//   Ravi PRESENT; Asha punched in and out.
//   Today (17 Sep): Floor 2 roster (Chitra); Chitra PRESENT and punched in. Ravi not marked yet.
//   Another hospital marks, punches and rosters today too: never counted here.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const NOON = Date.parse('2026-09-17T12:00:00+05:30');
let now = NOON;
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(now); else super(...args); }
  static now() { return now; }
}
const day = (d) => new RealDate(`2026-09-${d}T00:00:00Z`); // how a @db.Date column holds the India date
const at = (d, hhmm) => new RealDate(`2026-09-${d}T${hhmm}:00+05:30`);

let prisma, app, token;
const get = async (url) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
  return res.json();
};
const floors = (list) => list.map((f) => [f.name, f.rosterCount, f.assignedWorkerSlots, f.present, f.absent]);

async function hospital(name, tag) {
  const org = await prisma.organization.create({ data: { name, slug: `${name.split(' ')[0].toLowerCase()}-${tag}` } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const supWorker = await prisma.worker.create({ data: { orgId, name: 'Ravi', type: 'SUPERVISOR', linkedUserId: sup.id } });
  const qr = `TD${tag.toUpperCase()}`;
  const block = await prisma.location.create({ data: { orgId, name: 'Block', type: 'BUILDING', qrCode: `${qr}B` } });
  const floor = {};
  for (const n of [1, 2]) floor[n] = await prisma.location.create({ data: { orgId, name: `Floor ${n}`, type: 'FLOOR', parentId: block.id, qrCode: `${qr}F${n}` } });
  const worker = async (wName) => prisma.worker.create({ data: { orgId, name: wName } });
  const mark = (workerId, d, status) => prisma.attendance.create({ data: { orgId, workerId, markedById: sup.id, date: day(d), shift: 'GENERAL', status } });
  const roster = (d, f, ws) => prisma.dutyRoster.create({ data: { orgId, date: day(d), shift: 'GENERAL', locationId: floor[f].id, supervisorId: sup.id, workers: { create: ws.map((w) => ({ workerId: w.id })) } } });
  const punch = (w, d, hhmm, punchType) => prisma.timePunch.create({ data: { orgId, workerId: w.id, punchTime: at(d, hhmm), punchType, date: day(d), shift: 'GENERAL' } });
  return { orgId, admin, supWorker, worker, mark, roster, punch };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);

  const h = await hospital('Today Hospital', tag);
  const asha = await h.worker('Asha'), bala = await h.worker('Bala'), chitra = await h.worker('Chitra');
  await h.mark(asha.id, 16, 'PRESENT');
  await h.mark(bala.id, 16, 'ABSENT');
  await h.mark(h.supWorker.id, 16, 'PRESENT');
  await h.roster(16, 1, [asha, bala]);
  await h.punch(asha, 16, '09:00', 'IN');
  await h.punch(asha, 16, '17:00', 'OUT');
  await h.mark(chitra.id, 17, 'PRESENT');
  await h.roster(17, 2, [chitra]);
  await h.punch(chitra, 17, '09:00', 'IN');

  const other = await hospital('Other Hospital', `${tag}x`);
  const dev = await other.worker('Dev');
  await other.mark(dev.id, 17, 'PRESENT');
  await other.mark(other.supWorker.id, 17, 'PRESENT');
  await other.roster(17, 2, [dev]);
  await other.punch(dev, 17, '08:00', 'IN');

  global.Date = FixedDate; // the app sees the fixed clock from here on
  token = require('jsonwebtoken').sign({ userId: h.admin.id, orgId: h.orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '2d' }); // the clock moves to the next day below
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('dashboard at 12:00: attendance, punches and floor coverage are today\'s only', { skip }, async () => {
  const d = await get('/api/analytics/dashboard');
  assert.deepEqual(d.attendanceSummary, { present: 1, absent: 0, leave: 0, halfDay: 0 });
  assert.deepEqual(d.timePunchSummary, { totalPunchedIn: 1, totalPunchedOut: 0, currentlyClockedIn: 1 });
  assert.deepEqual(floors(d.floorCoverage), [['Floor 2', 1, 1, 1, 0]]);
  assert.deepEqual(d.supervisorCoverage.map((s) => [s.name, s.rosterCount, s.floors.map((f) => f.name), s.attendanceSummary.unmarked]), [['Ravi', 1, ['Floor 2'], 1]]);
});

test('dashboard just before and just after midnight', { skip }, async () => {
  try {
    now = Date.parse('2026-09-17T23:59:00+05:30');
    assert.deepEqual((await get('/api/analytics/dashboard')).attendanceSummary, { present: 1, absent: 0, leave: 0, halfDay: 0 }, 'still the 17th');
    now = Date.parse('2026-09-18T00:30:00+05:30');
    const d = await get('/api/analytics/dashboard');
    assert.deepEqual(d.attendanceSummary, { present: 0, absent: 0, leave: 0, halfDay: 0 }, 'the 18th: nothing marked yet');
    assert.deepEqual(d.floorCoverage, []);
  } finally {
    now = NOON;
  }
});

test('analytics floor presence covers the chosen days only', { skip }, async () => {
  assert.deepEqual(floors((await get('/api/analytics/report?from=2026-09-17&to=2026-09-17')).floorCoverage), [['Floor 2', 1, 1, 1, 0]]);
  assert.deepEqual(floors((await get('/api/analytics/report?from=2026-09-16&to=2026-09-16')).floorCoverage), [['Floor 1', 1, 2, 1, 1]]);
});

test('supervisor attendance counts the chosen days only', { skip }, async () => {
  const ravi = async (from, to) => (await get(`/api/analytics/supervisors?from=${from}&to=${to}`)).find((s) => s.name === 'Ravi').attendance;
  assert.deepEqual(await ravi('2026-09-16', '2026-09-16'), { present: 1, absent: 0, leave: 0, halfDay: 0, total: 1 });
  assert.deepEqual(await ravi('2026-09-17', '2026-09-17'), { present: 0, absent: 0, leave: 0, halfDay: 0, total: 0 }, 'today: not marked yet');
});

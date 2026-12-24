'use strict';

// BUGS.md R2: rounds that have not started yet today counted as required (and so as missed).
// At 2 pm an Evening round that begins at 5 pm pulled the completion % down, turned today's
// heatmap cell red and lowered the NABH figure for a period that includes today.
// Owner's rule (2026-12-24): today's figures count only rounds that have STARTED; a round
// is missed only after it has ENDED; a round still running is simply not done yet.
//
//   Five rooms, three rounds (Morning 9-13, Afternoon 13-17, Evening 17-21), looked at 14:00.
//   Rooms 1-4 have all three rounds; Room 5 has Afternoon and Evening only.
//   Morning (ended):     Rooms 1-3 cleaned, Room 4 missed.
//   Afternoon (running): Room 1 cleaned.
//   Evening (not started): nothing can be done yet.
//   Started rounds: 4 + 5 = 9. Done: 4. Completion 44%.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const FIXED_NOW = Date.parse('2026-09-17T14:00:00+05:30');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}
const TODAY = '2026-09-17';
const at = (hhmm) => new RealDate(`${TODAY}T${hhmm}:00+05:30`);

let prisma, app, orgId, token;
const room = {};
const get = async (url) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
  return res.json();
};
const named = (list, n) => list.find((x) => x.name === room[n].name);

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Started Rounds Hospital', slug: `started-${tag}`, nabhEnabled: true } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  await prisma.shiftConfig.createMany({ data: [
    { orgId, shift: 'MORNING', startHour: 9, endHour: 13 },
    { orgId, shift: 'AFTERNOON', startHour: 13, endHour: 17 },
    { orgId, shift: 'EVENING', startHour: 17, endHour: 21 }
  ] });
  for (let n = 1; n <= 5; n++) {
    room[n] = await prisma.location.create({ data: { orgId, name: `Room ${n}`, type: 'ROOM', qrCode: `ST${tag.toUpperCase()}${n}` } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: room[n].id, frequency: 'THRICE_DAILY', shifts: n === 5 ? ['AFTERNOON', 'EVENING'] : ['MORNING', 'AFTERNOON', 'EVENING'] } });
  }
  const clean = (n, shift, when) => prisma.cleaningRecord.create({ data: { orgId, locationId: room[n].id, supervisorId: sup.id, shift, cleanedAt: when } });
  for (const n of [1, 2, 3]) await clean(n, 'MORNING', at('10:00'));
  await clean(1, 'AFTERNOON', at('13:30'));

  global.Date = FixedDate; // the app sees 14:00 from here on
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('dashboard at 14:00: 4 done of the 9 rounds that have started; the Evening round is "upcoming"', { skip }, async () => {
  const d = await get('/api/analytics/dashboard');
  assert.equal(d.completionRate, 44);
  assert.deepEqual(d.shiftProgress.MORNING, { required: 4, done: 3, upcoming: 0 });
  assert.deepEqual(d.shiftProgress.AFTERNOON, { required: 5, done: 1, upcoming: 0 });
  assert.deepEqual(d.shiftProgress.EVENING, { required: 0, done: 0, upcoming: 5 });
});

test('overdue list: only the round that ended undone', { skip }, async () => {
  const o = await get('/api/analytics/overdue');
  assert.deepEqual(o.overdue.map((x) => [x.location.name, x.missingShift]), [['Room 4', 'MORNING']]);
});

test('analytics report for today: 44% overall; nothing required yet for the Evening', { skip }, async () => {
  const r = await get(`/api/analytics/report?from=${TODAY}&to=${TODAY}`);
  assert.equal(r.summary.overallCompletionRate, 44);
  assert.deepEqual([r.shiftCompletion.MORNING.required, r.shiftCompletion.AFTERNOON.required, r.shiftCompletion.EVENING.required], [4, 5, 0]);
  const b = (n) => { const x = named(r.locationBreakdown, n); return [x.done, x.expected, x.completionRate]; };
  assert.deepEqual(b(1), [2, 2, 100]);
  assert.deepEqual(b(2), [1, 2, 50]);
  assert.deepEqual(b(4), [0, 2, 0]);
  assert.deepEqual(b(5), [0, 1, 0]);
});

test('heatmap and room history today: red only where a round ended undone', { skip }, async () => {
  const h = await get(`/api/analytics/room-heatmap?from=${TODAY}&to=${TODAY}`);
  const cell = (n) => { const d = named(h.locations, n).days[0]; return [d.status, d.done, d.required]; };
  assert.deepEqual(cell(1), ['CLEANED', 2, 2], 'both started rounds done');
  assert.deepEqual(cell(2), ['PARTIAL', 1, 2], 'Morning done, Afternoon still running');
  assert.deepEqual(cell(4), ['NOT_CLEANED', 0, 2], 'Morning ended undone');
  assert.deepEqual(cell(5), ['UPCOMING', 0, 1], 'its only started round is still running: not missed');
  const hist = await get(`/api/analytics/room/${room[5].id}/history?days=1`);
  assert.deepEqual([hist.dailyStatus[0].status, hist.dailyStatus[0].required], ['UPCOMING', 1]);
  const hist4 = await get(`/api/analytics/room/${room[4].id}/history?days=1`);
  assert.equal(hist4.dailyStatus[0].status, 'NOT_CLEANED');
});

test('NABH for a period that includes today counts only started rounds', { skip }, async () => {
  const s = (await get(`/api/nabh/preview?from=2026-09-16&to=${TODAY}`)).summary;
  // Yesterday: 4 rooms x 3 + Room 5 x 2 = 14 rounds, none done. Today: 9 started, 4 done.
  assert.deepEqual([s.totalRequired, s.totalDone, s.complianceRate], [23, 4, 17.4]);
});

test('PDF report data and the AI assistant agree', { skip }, async () => {
  const pdf = await require('../../src/routes/reports').gatherReportData(orgId, at('00:00'), new RealDate(`${TODAY}T23:59:59.999+05:30`));
  assert.deepEqual([pdf.shiftProgress.req.MORNING, pdf.shiftProgress.req.AFTERNOON, pdf.shiftProgress.req.EVENING], [4, 5, 0]);
  assert.equal(pdf.overdueToday, 5, 'started and not done yet: 9 - 4');
  const ai = require('../../src/routes/ai').dataForTests;
  const d = await ai.fetchDashboardData(orgId);
  assert.deepEqual([d.completionRate, d.shiftProgress.MORNING, d.shiftProgress.AFTERNOON, d.shiftProgress.EVENING], [44, { required: 4, done: 3 }, { required: 5, done: 1 }, { required: 0, done: 0 }]);
  const rs = await ai.fetchRoomStatusData(orgId);
  assert.equal(named(rs, 1).status, 'CLEANED', 'both started rounds done');
  assert.deepEqual(named(rs, 1).requiredShifts, ['MORNING', 'AFTERNOON']);
});

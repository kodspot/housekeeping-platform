'use strict';

// Review admin-reports-1: the dashboard's Night tile and completion %, the AI assistant's "today"
// numbers and the PDF's today round table read records from India midnight, while the room board
// on the same screen reads the night that is running (roundOccurrence, bugs N3/N5). Between 20:00
// and midnight they counted last night's after-midnight cleanings as done tonight; after midnight
// they missed this night's cleanings from before midnight. All four must agree.
//
//   Night round 20:00-06:00 (as the live hospital). Rooms A, B, C on the Night round.
//   Room A cleaned 17 Sep 01:00 (last night), Room B cleaned 17 Sep 21:00 (tonight),
//   Room C cleaned 18 Sep 00:30 (tonight, after midnight; made in the second test).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const RealDate = Date;
const at = (s) => new RealDate(s.replace(' ', 'T') + ':00+05:30');
let now = at('2026-09-17 21:30');
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(now.getTime()); else super(...args); }
  static now() { return now.getTime(); }
}

let prisma, app, token, orgId, supId;
const room = {};
const get = async (url) => {
  const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
  return res.json();
};
const clean = (n, when) => prisma.cleaningRecord.create({ data: { orgId, locationId: room[n].id, supervisorId: supId, shift: 'NIGHT', cleanedAt: at(when) } });

// Night done count on every view of "today".
async function nightDone() {
  const board = (await get('/api/analytics/room-status?shift=NIGHT')).filter((r) => r.status === 'CLEANED').map((r) => r.name).sort();
  const dash = await get('/api/analytics/dashboard');
  const ai = await require('../../src/routes/ai').dataForTests.fetchDashboardData(orgId);
  const pdf = await require('../../src/routes/reports').gatherReportData(orgId, at('2026-09-01 00:00'), now);
  return {
    board,
    tile: dash.shiftProgress.NIGHT.done, tileRequired: dash.shiftProgress.NIGHT.required, rate: dash.completionRate,
    ai: ai.shiftProgress.NIGHT.done, aiRate: ai.completionRate,
    pdf: pdf.shiftProgress.done.NIGHT
  };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Night Tile Hospital', slug: `night-tile-${tag}` } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  supId = (await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } })).id;
  await prisma.shiftConfig.create({ data: { orgId, shift: 'NIGHT', startHour: 20, endHour: 6 } });
  for (const n of ['A', 'B', 'C']) {
    room[n] = await prisma.location.create({ data: { orgId, name: `Room ${n}`, type: 'ROOM', qrCode: `NT${tag.toUpperCase()}${n}` } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: room[n].id, frequency: 'ONCE_DAILY', shifts: ['NIGHT'] } });
  }
  await clean('A', '2026-09-17 01:00');
  await clean('B', '2026-09-17 21:00');

  global.Date = FixedDate;
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '7d' });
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

test('17 Sep 21:30: last night\'s 01:00 cleaning of Room A is not done tonight on any view', { skip }, async () => {
  now = at('2026-09-17 21:30');
  assert.deepEqual(await nightDone(), { board: ['Room B'], tile: 1, tileRequired: 3, rate: 33, ai: 1, aiRate: 33, pdf: 1 });
});

test('18 Sep 01:00: this night\'s 21:00 cleaning of Room B still counts after midnight on every view', { skip }, async () => {
  await clean('C', '2026-09-18 00:30');
  now = at('2026-09-18 01:00');
  assert.deepEqual(await nightDone(), { board: ['Room B', 'Room C'], tile: 2, tileRequired: 3, rate: 67, ai: 2, aiRate: 67, pdf: 2 });
});

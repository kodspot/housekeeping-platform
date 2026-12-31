'use strict';

// Bug I3: the AI assistant's completion % divided every cleaning record of the day by the
// rounds due, so a room cleaned twice or a room with no schedule pushed it up (even above
// 100%) and it disagreed with the dashboard, which counts each scheduled round done once.
// Scenario (17 Sep 2026, 12:00 India time): Rooms 1-3 have a morning round; Room 1 is
// cleaned twice (again after a complaint), Room 2 once, Room 3 not yet; Room 4 has no
// schedule and is cleaned once. Dashboard: 2 of 3 rounds done = 67%. The AI said 4/3 = 133%,
// and the greeting's quick peek 4 cleanings / 4 rooms = 100% "coverage".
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
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(NOON); else super(...args); }
  static now() { return NOON; }
}
const at = (hhmm) => new RealDate(`2026-09-17T${hhmm}:00+05:30`);

let prisma, app, token, ai, orgId;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ai = require('../../src/routes/ai').dataForTests;

  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Completion Hospital', slug: `ai-comp-${tag}` } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const rooms = [];
  for (let i = 1; i <= 4; i++) rooms.push(await prisma.location.create({ data: { orgId, name: `Room ${i}`, type: 'ROOM', qrCode: `AICOMP-${tag}-${i}` } }));
  for (const r of rooms.slice(0, 3)) await prisma.cleaningSchedule.create({ data: { orgId, locationId: r.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  const clean = (room, hhmm) => prisma.cleaningRecord.create({ data: { orgId, locationId: room.id, supervisorId: sup.id, shift: 'MORNING', cleanedAt: at(hhmm) } });
  await clean(rooms[0], '07:00');
  await clean(rooms[0], '10:30');
  await clean(rooms[1], '08:00');
  await clean(rooms[3], '09:00');

  global.Date = FixedDate;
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

test('the AI completion % is the dashboard\'s: each scheduled round done counts once', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/analytics/dashboard', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const dash = res.json();
  const mine = await ai.fetchDashboardData(orgId);
  assert.equal(dash.completionRate, 67, 'the dashboard: 2 of 3 morning rounds');
  assert.equal(mine.completionRate, dash.completionRate);
  assert.deepEqual(mine.shiftProgress.MORNING, { required: dash.shiftProgress.MORNING.required, done: dash.shiftProgress.MORNING.done });
  assert.equal(mine.todayRecords, 4, 'cleanings today still counts every record');
});

test('the greeting\'s quick peek shows the same completion, never above 100%', { skip }, async () => {
  const md = await ai.sqlGreeting(orgId, 'hi');
  assert.match(md, /4 cleanings done today across 4 locations \(67% complete\)/);
});

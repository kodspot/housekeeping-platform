'use strict';

// A night round (20:00 to 06:00) in the period report (31 Dec 2026, the live hospital's rounds): a
// room cleaned at 01:00 was cleaned in the night that began the evening before. It was filed under
// the next day, so cleaned nights read as missed and the period's percentage fell after the update.
// Also today's screens at 07:00: last night's missed rooms are required, not left out.
// Needs INTEGRATION_DATABASE_URL (a disposable, migrated PostgreSQL database).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app, token, orgId, rooms;

before(async () => {
  if (skip) return;
  Object.assign(process.env, { DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'x', R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000' });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Night period', slug: 'night-period-' + tag } });
  orgId = org.id;
  const u = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `np-${tag}@example.invalid`, passwordHash: 'x' } });
  token = require('jsonwebtoken').sign({ userId: u.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'NIGHT', startHour: 20, endHour: 6 } });
  rooms = [];
  for (const n of ['A', 'B']) {
    const r = await prisma.location.create({ data: { orgId, name: 'Ward ' + n, type: 'ROOM', qrCode: 'NP' + n + tag.toUpperCase() } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: r.id, frequency: 'ONCE_DAILY', shifts: ['NIGHT'] } });
    rooms.push(r);
  }
  const rec = (room, iso) => prisma.cleaningRecord.create({ data: { orgId, locationId: room.id, supervisorId: u.id, shift: 'NIGHT', cleanedAt: new Date(iso + '+05:30') } });
  // Ward A: the nights of 10, 11 and 12 September, one before and two after midnight. Ward B: only the 11th.
  await rec(rooms[0], '2026-09-10T22:00:00'); await rec(rooms[0], '2026-09-12T01:00:00'); await rec(rooms[0], '2026-09-13T05:30:00');
  await rec(rooms[1], '2026-09-12T02:00:00'); await rec(rooms[1], '2026-09-10T03:00:00'); // the second: the night of the 9th
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});
after(async () => { if (skip) return; await app.close(); await prisma.$disconnect(); });

test('each night counts on the day it began, also the last night of the period', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/analytics/report?from=2026-09-10&to=2026-09-12', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const by = Object.fromEntries(res.json().locationBreakdown.map((l) => [l.name, [l.done, l.expected]]));
  assert.deepEqual(by, { 'Ward A': [3, 3], 'Ward B': [1, 3] });
});

test('at 07:00 the night round has ended: its rooms are required, not "still to come"', { skip }, () => {
  const { notStartedToday } = require('../../src/services/round-times');
  const times = { NIGHT: { startHour: 20, startMin: 0, endHour: 6, endMin: 0 }, EVENING: { startHour: 17, startMin: 0, endHour: 20, endMin: 0 } };
  const at7 = new Date('2026-09-17T07:00:00+05:30');
  assert.deepEqual([notStartedToday(times, 'NIGHT', '2026-09-17', at7), notStartedToday(times, 'EVENING', '2026-09-17', at7), notStartedToday(times, 'NIGHT', '2026-09-18', at7)], [false, true, true]);
});

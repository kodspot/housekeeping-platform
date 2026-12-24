'use strict';

// BUGS.md R4: a room scheduled "Weekly" was expected every day on the dashboard, the overdue
// list, the room board, problem locations, the heatmap, room history and the PDF, so it showed
// as missed six days out of seven. A weekly room is due on a day only when it has not been
// cleaned (for that round) in the six days before; cleaned within the week = not due.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, orgId;
const day = (ago) => new Date(Date.now() + 5.5 * 3600000 - ago * 86400000).toISOString().slice(0, 10);
const get = async (url) => { const r = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
const named = (list, name) => list.find((x) => (x.name || (x.location && x.location.name)) === name);

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Weekly Hospital', slug: `weekly-${tag}` } });
  orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  // GENERAL (whole-day) round, so "ended" does not depend on the hour the test runs.
  const room = async (name, frequency) => {
    const r = await prisma.location.create({ data: { orgId, name, type: 'ROOM', qrCode: `WK${tag.toUpperCase()}${name.slice(-1)}` } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: r.id, frequency, shifts: ['GENERAL'] } });
    return r;
  };
  const store = await room('Store W', 'WEEKLY'); // cleaned three days ago
  await room('Store X', 'WEEKLY'); // never cleaned
  await room('Room D', 'ONCE_DAILY'); // never cleaned
  await prisma.cleaningRecord.create({ data: { orgId, locationId: store.id, supervisorId: sup.id, shift: 'GENERAL', cleanedAt: new Date(`${day(3)}T10:00:00+05:30`) } });
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});
after(async () => { if (app) await app.close(); if (prisma) await prisma.$disconnect(); });

test('overdue list for yesterday: the weekly room cleaned this week is not on it; the uncleaned ones are', { skip }, async () => {
  const o = await get(`/api/analytics/overdue?date=${day(1)}`);
  assert.deepEqual(o.overdue.map((x) => x.location.name).sort(), ['Room D', 'Store X']);
});

test('room board for yesterday: not due, not "not cleaned"', { skip }, async () => {
  const rooms = await get(`/api/analytics/room-status?date=${day(1)}`);
  assert.deepEqual([named(rooms, 'Store W').status, named(rooms, 'Store W').requiredShifts], ['NOT_DUE', []]);
  assert.equal(named(rooms, 'Store X').status, 'NOT_CLEANED');
  assert.equal(named(rooms, 'Room D').status, 'NOT_CLEANED');
});

test('heatmap and room history: due before the cleaning, cleaned on the day, not due for the rest of the week', { skip }, async () => {
  const h = await get(`/api/analytics/room-heatmap?from=${day(4)}&to=${day(1)}`);
  const cells = (name) => named(h.locations, name).days.map((d) => d.status);
  assert.deepEqual(cells('Store W'), ['NOT_CLEANED', 'CLEANED', 'NOT_DUE', 'NOT_DUE']);
  assert.deepEqual(cells('Store X'), ['NOT_CLEANED', 'NOT_CLEANED', 'NOT_CLEANED', 'NOT_CLEANED']);
  assert.equal(named(h.locations, 'Store W').score, 50, 'one missed day and one cleaned day; days not due do not count');
  const store = await prisma.location.findFirst({ where: { orgId, name: 'Store W' } });
  const hist = await get(`/api/analytics/room/${store.id}/history?days=5`);
  assert.deepEqual(hist.dailyStatus.map((d) => d.status), ['NOT_DUE', 'NOT_DUE', 'NOT_DUE', 'CLEANED', 'NOT_CLEANED'], 'today back to four days ago');
});

test('dashboard today: only rooms that are due are required', { skip }, async () => {
  const d = await get('/api/analytics/dashboard');
  assert.deepEqual(d.shiftProgress.GENERAL, { required: 2, done: 0, upcoming: 0 }, 'Store X and Room D; Store W was cleaned this week');
  const p = await get('/api/analytics/problem-locations?days=7');
  assert.ok(!p.locations.some((l) => l.location.name === 'Store W'));
});

test('PDF report data and the AI assistant agree', { skip }, async () => {
  const pdf = await require('../../src/routes/reports').gatherReportData(orgId, new Date(`${day(4)}T00:00:00+05:30`), new Date(`${day(0)}T23:59:59.999+05:30`));
  assert.equal(pdf.shiftProgress.req.GENERAL, 2);
  const ai = require('../../src/routes/ai').dataForTests;
  assert.equal((await ai.fetchDashboardData(orgId)).shiftProgress.GENERAL.required, 2);
  assert.equal(named(await ai.fetchRoomStatusData(orgId), 'Store W').status, 'NOT_DUE');
  assert.ok(!(await ai.fetchOverdueData(orgId)).overdue.some((x) => x.location === 'Store W'));
});

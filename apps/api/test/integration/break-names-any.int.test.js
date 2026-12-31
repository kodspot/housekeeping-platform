'use strict';

// Bug A7: the break buttons failed with "Validation failed" unless the hospital's breaks were
// named exactly "Tea Break" or "Lunch Break".
// Scenario: semi mode. The hospital's work shift has breaks "Tea break" and "Lunch" (as Demo City
// on dev). The supervisor page builds its break buttons from those names and taps "Tea break".
// The server must take it, and the break-status list must show the worker on that break.
// The two old names keep working (pages without a break setup send them), and a name the hospital
// never set up, or one only another hospital set up, is still refused.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, asha, ravi, DAY;

const brk = (action, breakName, workerIds) => app.inject({
  method: 'POST', url: '/api/time-punch/break', headers: { authorization: `Bearer ${token}` },
  payload: { date: DAY, shift: 'GENERAL', breakName, action, workerIds }
});
const status = async () => (await app.inject({
  method: 'GET', url: `/api/time-punch/break-status?date=${DAY}&shift=GENERAL`, headers: { authorization: `Bearer ${token}` }
})).json();

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  DAY = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); // today in India
  const date = new Date(DAY + 'T00:00:00Z');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Break Names Hospital', slug: `brknames-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `brkother-${tag}`, attendanceMode: 'semi' } });
  await prisma.workShift.create({ data: { orgId: other.id, name: 'Day', startHour: 9, endHour: 17, breaks: [{ name: 'Siesta', startHour: 14, startMin: 0, durationMins: 30 }] } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  await prisma.shiftConfig.create({ data: { orgId, shift: 'GENERAL', startHour: 0, endHour: 23, endMin: 59 } });
  const ws = await prisma.workShift.create({
    data: {
      orgId, name: 'Day 9-5', startHour: 9, endHour: 17,
      breaks: [{ name: 'Tea break', startHour: 11, startMin: 0, durationMins: 15 }, { name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }]
    }
  });
  asha = await prisma.worker.create({ data: { orgId, name: 'Asha', workShiftId: ws.id } });
  ravi = await prisma.worker.create({ data: { orgId, name: 'Ravi', workShiftId: ws.id } });
  for (const w of [asha, ravi]) {
    await prisma.attendance.create({ data: { orgId, workerId: w.id, markedById: sup.id, date, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  }
  token = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('a break named as the hospital set it up starts, shows, and ends', { skip }, async () => {
  const start = await brk('start', 'Tea break', [asha.id]);
  assert.equal(start.statusCode, 200, start.body);
  const s = await status();
  const mine = (s.workers[asha.id] || []).find(b => b.name === 'Tea break');
  assert.ok(mine && mine.active, 'the break-status list shows Asha on "Tea break"');
  assert.deepEqual(s.breakConfig.map(b => b.name), ['Tea break', 'Lunch']);
  assert.equal((await brk('end', 'Tea break', [asha.id])).statusCode, 200);
  const done = (await status()).workers[asha.id].find(b => b.name === 'Tea break');
  assert.equal(done.active, false);
  assert.equal(typeof done.durationMins, 'number');
  assert.equal((await brk('start', 'Lunch', [asha.id])).statusCode, 200);
});

test('the old names still work and are stored as before', { skip }, async () => {
  assert.equal((await brk('start', 'Tea Break', [ravi.id])).statusCode, 200);
  const p = await prisma.timePunch.findFirst({ where: { workerId: ravi.id, punchType: 'OUT' } });
  assert.equal(p.note, 'Tea Break');
  assert.ok((await status()).workers[ravi.id].find(b => b.name === 'Tea Break').active);
});

test('a name this hospital never set up is refused, even if another hospital has it', { skip }, async () => {
  assert.equal((await brk('start', 'Smoke', [ravi.id])).statusCode, 400);
  assert.equal((await brk('start', 'Siesta', [ravi.id])).statusCode, 400);
  assert.equal(await prisma.timePunch.count({ where: { workerId: ravi.id, note: { in: ['Smoke', 'Siesta'] } } }), 0);
});

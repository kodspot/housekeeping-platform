'use strict';

// A supervisor's day for the admin (owner 2026-12-30): the day list of the individual report
// shows the floors she checked in on, in time order, and the period shows how many clock times
// she entered by hand (start times given with the Save, finish times entered later). Nobody
// approves those entries; the admin sees how often they happen.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const DAY = '2026-09-17';
const at = (hhmm) => new Date(`${DAY}T${hhmm}:00+05:30`);
let prisma, app, h, other;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Meena', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  await prisma.worker.create({ data: { orgId, name: 'Meena', type: 'SUPERVISOR', linkedUserId: sup.id } });
  const ravi = await prisma.worker.create({ data: { orgId, name: 'Ravi' } });
  const floors = [];
  for (const n of ['Floor 1', 'Floor 2']) floors.push(await prisma.location.create({ data: { orgId, name: n, type: 'FLOOR', qrCode: `${tag}-${n.replace(' ', '')}` } }));
  const date = new Date(DAY + 'T00:00:00Z');
  await prisma.floorCheckIn.createMany({ data: [
    { orgId, supervisorId: sup.id, locationId: floors[1].id, date, scannedAt: at('11:20'), endsAt: at('17:00'), method: 'ROOM_QR', byUserId: sup.id },
    { orgId, supervisorId: sup.id, locationId: floors[0].id, date, scannedAt: at('09:35'), endsAt: at('17:00'), method: 'FLOOR_QR', byUserId: sup.id }
  ] });
  const punch = (punchType, hhmm, note, markedById) => ({ orgId, workerId: ravi.id, date, shift: 'GENERAL', punchType, punchTime: at(hhmm), note, markedById, source: 'supervisor' });
  await prisma.timePunch.createMany({ data: [
    punch('IN', '09:00', 'Start time entered with attendance', sup.id),
    punch('OUT', '18:30', 'Finish entered later: stayed for the deep clean', sup.id),
    punch('IN', '09:00', 'Start time entered with attendance', admin.id) // entered by someone else: not hers
  ] });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, sup, token };
}
const report = (who, supId) => app.inject({ method: 'GET', url: `/api/attendance/report/individual?id=${supId}&type=supervisor&from=2026-09-01&to=2026-09-30`, headers: { authorization: `Bearer ${who.token}` } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
  h = await hospital('Supday');
  other = await hospital('Supdayother');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('the supervisor\'s day lists her floor check-ins in time order; the period counts the clock times she entered', { skip }, async () => {
  const res = await report(h, h.sup.id);
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const body = res.json();
  const day = body.days.find(d => d.date === DAY);
  assert.deepEqual(day.floors, [
    { floor: 'Floor 1', at: at('09:35').toISOString(), method: 'FLOOR_QR' },
    { floor: 'Floor 2', at: at('11:20').toISOString(), method: 'ROOM_QR' }
  ]);
  assert.deepEqual([body.hours.startTimesEntered, body.hours.finishTimesEntered], [1, 1]);
});

test('another hospital\'s admin cannot open this supervisor\'s day', { skip }, async () => {
  assert.equal((await report(other, h.sup.id)).statusCode, 404);
});

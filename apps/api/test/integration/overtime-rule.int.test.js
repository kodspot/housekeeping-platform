'use strict';

// W15 (owner decision 2026-12-30): overtime is the time after the work shift's end that is
// beyond a full day, counted in full once it reaches the hospital's own minimum (setting
// "Overtime counts after", 1 hour unless changed). Real clock-outs through the API, in two
// hospitals: one keeps the default, the other counts any time after the shift.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app, hourly, anyTime;

async function hospital(name, overtimeAfter) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}`, attendanceMode: 'semi' } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const day = await prisma.workShift.create({ data: { orgId, name: 'Day 9-5', startHour: 9, endHour: 17, autoDeductBreaks: false } });
  await prisma.organization.update({ where: { id: orgId }, data: { defaultWorkShiftId: day.id } });
  if (overtimeAfter !== undefined) await prisma.orgSetting.create({ data: { orgId, key: 'attendance.overtimeAfter', value: overtimeAfter, updatedById: admin.id } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, token };
}

// One person's day: [worked, late, overtime] in minutes.
async function workDay(h, date, inAt, outAt) {
  const worker = await prisma.worker.create({ data: { orgId: h.orgId, name: `W ${date} ${inAt}` } });
  let res;
  for (const [punchType, at] of [['IN', inAt], ['OUT', outAt]]) {
    res = await app.inject({
      method: 'POST', url: '/api/time-punch', headers: { authorization: `Bearer ${h.token}` },
      payload: { workerId: worker.id, date, shift: 'GENERAL', punchType, punchTime: new Date(`${date}T${at}:00+05:30`).toISOString() }
    });
    assert.equal(res.statusCode, 200, res.body);
  }
  const a = res.json().attendance;
  return [a.totalWorkMins, a.lateByMins, a.overtimeMins];
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
  hourly = await hospital('Othourly');
  anyTime = await hospital('Otanytime', '0');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('the owner\'s table for a 9-5 shift with the 1-hour default', { skip }, async () => {
  const D = '2026-09-17';
  assert.deepEqual(await workDay(hourly, D, '09:00', '17:30'), [510, 0, 0]);
  assert.deepEqual(await workDay(hourly, D, '09:00', '18:00'), [540, 0, 60]);
  assert.deepEqual(await workDay(hourly, D, '09:00', '18:45'), [585, 0, 105]);
  assert.deepEqual(await workDay(hourly, D, '08:00', '16:00'), [480, 0, 0]);
  assert.deepEqual(await workDay(hourly, D, '08:00', '17:00'), [540, 0, 0]);
  assert.deepEqual(await workDay(hourly, D, '10:00', '18:00'), [480, 60, 0]);
  assert.deepEqual(await workDay(hourly, D, '10:00', '19:00'), [540, 60, 60]);
});

test('a night work shift (21:00-07:00): overtime is counted from its end the next morning', { skip }, async () => {
  const night = await prisma.workShift.create({ data: { orgId: hourly.orgId, name: 'Night 9-7', startHour: 21, endHour: 7, autoDeductBreaks: false } });
  const worker = await prisma.worker.create({ data: { orgId: hourly.orgId, name: 'Night worker', workShiftId: night.id } });
  let res;
  for (const [punchType, at] of [['IN', '2026-09-17T21:00:00+05:30'], ['OUT', '2026-09-18T08:15:00+05:30']]) {
    res = await app.inject({
      method: 'POST', url: '/api/time-punch', headers: { authorization: `Bearer ${hourly.token}` },
      payload: { workerId: worker.id, date: '2026-09-17', shift: 'GENERAL', punchType, punchTime: new Date(at).toISOString() }
    });
    assert.equal(res.statusCode, 200, res.body);
  }
  const a = res.json().attendance;
  assert.deepEqual([a.totalWorkMins, a.expectedWorkMins, a.lateByMins, a.overtimeMins], [675, 600, 0, 75]);
});

test('each hospital has its own minimum: one hospital\'s choice does not reach the other', { skip }, async () => {
  const D = '2026-09-18';
  assert.deepEqual(await workDay(anyTime, D, '09:00', '17:10'), [490, 0, 10]);
  assert.deepEqual(await workDay(hourly, D, '09:00', '17:10'), [490, 0, 0]);
});

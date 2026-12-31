'use strict';

// Bug A8: a break on a worker who never clocked in turned them HALF_DAY (or ABSENT), and the
// break's end showed as their clock-in time.
// Scenario: semi mode. The supervisor marks Asha Present on the roster (no clock-in punch),
// later taps Tea Break start and end. The break-end punch was read as her clock-in, her hours
// were counted from there, her status dropped, and the next break was refused ("Not marked PRESENT").
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, orgId, asha, ravi, DAY, date, clockIn;

const brk = (action, breakName, workerIds) => app.inject({
  method: 'POST', url: '/api/time-punch/break', headers: { authorization: `Bearer ${token}` },
  payload: { date: DAY, shift: 'GENERAL', breakName, action, workerIds }
});
const row = (w) => prisma.attendance.findUnique({ where: { workerId_date_shift: { workerId: w.id, date, shift: 'GENERAL' } } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  DAY = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); // today in India
  date = new Date(DAY + 'T00:00:00Z');
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Breaks Hospital', slug: `breaks-${tag}`, attendanceMode: 'semi' } });
  orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  // A short round, so hours counted from "now" can never reach the Present threshold by accident.
  await prisma.shiftConfig.create({ data: { orgId, shift: 'GENERAL', startHour: 0, endHour: 23, endMin: 59 } });
  asha = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  ravi = await prisma.worker.create({ data: { orgId, name: 'Ravi' } });
  for (const w of [asha, ravi]) {
    await prisma.attendance.create({ data: { orgId, workerId: w.id, markedById: sup.id, date, shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  }
  // Ravi did clock in, at the start of the India day. (It was put at UTC midnight, 05:30 India
  // time: run between 00:00 and 05:30 India time, the breaks came before it and the test failed.)
  clockIn = new Date(DAY + 'T00:00:00+05:30');
  await prisma.timePunch.create({ data: { orgId, workerId: ravi.id, date, shift: 'GENERAL', punchType: 'IN', punchTime: clockIn, markedById: sup.id, source: 'supervisor' } });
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

test('a break on a worker marked Present without a clock-in leaves their attendance alone', { skip }, async () => {
  assert.equal((await brk('start', 'Tea Break', [asha.id])).statusCode, 200);
  assert.equal((await brk('end', 'Tea Break', [asha.id])).statusCode, 200);
  const a = await row(asha);
  assert.equal(a.status, 'PRESENT');
  assert.equal(a.firstIn, null, 'the end of a break is not a clock-in');
  assert.equal(a.source, 'supervisor');
  // and the next break is still allowed
  assert.equal((await brk('start', 'Lunch Break', [asha.id])).statusCode, 200);
});

test('a worker who did clock in still gets their hours recalculated when a break ends', { skip }, async () => {
  assert.equal((await brk('start', 'Tea Break', [ravi.id])).statusCode, 200);
  assert.equal((await brk('end', 'Tea Break', [ravi.id])).statusCode, 200);
  const a = await row(ravi);
  assert.equal(a.firstIn.getTime(), clockIn.getTime(), 'clock-in stays the real one');
  assert.equal(a.punchCount, 3);
});

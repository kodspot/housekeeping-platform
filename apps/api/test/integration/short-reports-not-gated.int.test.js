'use strict';

// H40 L4 / review admin-reports-3: the heavy-report gate (src/lib/heavy-gate.js, bug S15) also held
// the Analytics page (/analytics/report) and the NABH screen (/nabh/preview) for every period, so
// while any two long exports ran anywhere, an admin opening Analytics > Today got "Server is busy".
// A month or less is an everyday screen and is answered; longer periods still queue at the gate.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, heavyGate;
const inject = (url) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ({ heavyGate } = require('../../src/lib/heavy-gate'));
  const tag = crypto.randomBytes(4).toString('hex');
  const org = await prisma.organization.create({ data: { name: `Gate ${tag}`, slug: `gate-${tag}`, nabhEnabled: true } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `gate-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  await prisma.location.create({ data: { orgId: org.id, name: 'Room 1', type: 'ROOM', qrCode: `GATE${tag}` } });
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = require('fastify')();
  app.register(require('../../src/routes/analytics'), { prefix: '/api' });
  app.register(require('../../src/routes/nabh'), { prefix: '/api' });
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('with two long exports running elsewhere, a 7-day Analytics or NABH screen is answered; 90 days still waits', { skip }, async () => {
  // Two other hospitals' year-long exports hold both slots of the gate.
  const others = [{ user: { orgId: 'other-1' } }, { user: { orgId: 'other-2' } }];
  for (const r of others) await heavyGate.enter(r, {});
  try {
    const week = await inject('/api/analytics/report?from=2026-09-10&to=2026-09-16');
    assert.equal(week.statusCode, 200, week.body.slice(0, 300));
    const today = await inject('/api/analytics/report');
    assert.equal(today.statusCode, 200, today.body.slice(0, 300));
    const month = await inject('/api/analytics/report?from=2026-08-01&to=2026-08-31');
    assert.equal(month.statusCode, 200, '31 days is still a short period');
    const nabhWeek = await inject('/api/nabh/preview?from=2026-09-10&to=2026-09-16');
    assert.equal(nabhWeek.statusCode, 200, nabhWeek.body.slice(0, 300));

    const quarter = await inject('/api/analytics/report?from=2026-06-18&to=2026-09-16');
    assert.equal(quarter.statusCode, 503);
    assert.equal(quarter.json().code, 'REPORT_BUSY');
    const sinceSpring = await inject('/api/analytics/report?from=2026-03-01');
    assert.equal(sinceSpring.statusCode, 503, 'a from date alone runs to today: a long period');
    const nabhQuarter = await inject('/api/nabh/preview?from=2026-06-18&to=2026-09-16');
    assert.equal(nabhQuarter.statusCode, 503);
    const nabhPdf = await inject('/api/nabh/report/pdf?from=2026-09-10&to=2026-09-16');
    assert.equal(nabhPdf.statusCode, 503, 'file exports keep the gate whatever the period');
  } finally {
    for (const r of others) await heavyGate.leave(r);
  }
  const quarterAfter = await inject('/api/analytics/report?from=2026-06-18&to=2026-09-16');
  assert.equal(quarterAfter.statusCode, 200, 'a short report never took a slot it did not give back');
});

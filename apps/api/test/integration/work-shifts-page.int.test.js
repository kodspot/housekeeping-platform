'use strict';

// Work Shifts page: the server side of what the page sends (the page itself is tested in
// test/admin-work-shifts-page.test.js).
// A16: a grace time of 0 minutes (no grace) is stored as 0, on create and on edit.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app;

// A made-up hospital with an admin; each test makes its own.
async function hospital(label) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: `${label} ${tag}`, slug: `${label.toLowerCase()}-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId: org.id, token };
}

const send = (h, method, url, payload) => app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${h.token}` }, ...(payload ? { payload } : {}) });

// The body the page's Save sends (admin-work-shifts.html).
const form = (graceMinutes) => ({ name: 'Strict 9-5', startHour: 9, startMin: 0, endHour: 17, endMin: 0, graceMinutes, autoDeductBreaks: true, isActive: true, isDefault: false, breaks: [] });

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
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('a work shift created with 0 grace minutes keeps 0 (A16)', { skip }, async () => {
  const h = await hospital('Grace');
  const res = await send(h, 'POST', '/work-shifts', form(0));
  assert.equal(res.statusCode, 201, res.body);
  assert.equal((await prisma.workShift.findUnique({ where: { id: res.json().id } })).graceMinutes, 0);
});

test('a work shift edited to 0 grace minutes stores 0 (A16)', { skip }, async () => {
  const h = await hospital('Grace');
  const shift = await prisma.workShift.create({ data: { orgId: h.orgId, name: 'Strict 9-5', startHour: 9, endHour: 17 } });
  assert.equal(shift.graceMinutes, 10, 'starts at the default');
  const res = await send(h, 'PATCH', `/work-shifts/${shift.id}`, form(0));
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await prisma.workShift.findUnique({ where: { id: shift.id } })).graceMinutes, 0);
});

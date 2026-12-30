'use strict';

// Holidays are each hospital's own list, and adding or removing one changes payable days
// (also of a month that has passed), so every change is kept in the history (owner 2026-12-30).
// Before: no history row was written.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app, a, b;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  return { orgId: org.id, adminId: admin.id, token: require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
}
const call = (method, url, h, payload) => app.inject({ method, url: '/api' + url, headers: { authorization: `Bearer ${h.token}` }, payload });
const history = async (h) => {
  await new Promise(r => setTimeout(r, 200)); // history rows are written after the answer
  return (await prisma.auditLog.findMany({ where: { orgId: h.orgId, entityType: 'Holiday' }, orderBy: { createdAt: 'asc' } })).map(l => [l.action, l.actorId, l.newValue || l.oldValue]);
};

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
  a = await hospital('Holidaysa');
  b = await hospital('Holidaysb');
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('adding, adding several and removing a holiday are each kept in the history', { skip }, async () => {
  const one = await call('POST', '/holidays', a, { date: '2026-11-08', name: 'Diwali', type: 'full' });
  assert.equal(one.statusCode, 201, one.body);
  const many = await call('POST', '/holidays/bulk', a, { holidays: [{ date: '2026-11-08', name: 'Diwali again', type: 'full' }, { date: '2027-01-26', name: 'Republic Day', type: 'full' }] });
  assert.deepEqual(many.json(), { created: 1, skipped: 1 });
  assert.equal((await call('DELETE', '/holidays/' + one.json().id, a)).statusCode, 200);
  assert.deepEqual(await history(a), [
    ['holiday_added', a.adminId, { date: '2026-11-08', name: 'Diwali', type: 'full' }],
    ['holidays_added', a.adminId, { count: 1, holidays: [{ date: '2027-01-26', name: 'Republic Day', type: 'full' }] }],
    ['holiday_removed', a.adminId, { date: '2026-11-08', name: 'Diwali', type: 'full' }]
  ]);
});

test('each hospital keeps its own holiday list: another hospital can neither see nor remove it', { skip }, async () => {
  const mine = (await call('GET', '/holidays', a)).json();
  assert.deepEqual(mine.map(h => h.name), ['Republic Day']);
  assert.deepEqual((await call('GET', '/holidays', b)).json(), []);
  assert.equal((await call('DELETE', '/holidays/' + mine[0].id, b)).statusCode, 404);
  assert.equal((await call('GET', '/holidays', a)).json().length, 1);
  assert.deepEqual(await history(b), []);
});

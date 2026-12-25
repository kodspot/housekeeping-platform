'use strict';

// Bug T2: the ticket list hides tickets created more than 30 days ago when no status is asked
// for. That window keeps the list light, but it also hid OPEN and IN_PROGRESS tickets: the
// supervisor's Pool badge counted an old complaint nobody could see or pick up, and the admin's
// "All Status" view lost it too. Commit aa9d75a already said live work must never be hidden.
// Scenario: a guest complaint was raised 40 days ago and nobody picked it up; another was picked
// up by Supervisor A 40 days ago and is still In Progress. Both must still be on the lists.
// Old RESOLVED/CLOSED tickets stay outside the default window, as before.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, oldPool, oldMine, oldDone, freshDone, supToken, adminToken, otherAdminToken;
const call = (token, url) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
const sign = (user) => require('jsonwebtoken').sign({ userId: user.id, orgId: user.orgId, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
const ids = (res) => res.json().tickets.map((t) => t.id);

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Old Tickets Hospital', slug: `oldtk-${tag}` } });
  const user = (name, role, o = org.id) => prisma.user.create({ data: { orgId: o, name, role, email: `${name.replace(/ /g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
  const admin = await user('Admin', 'ADMIN');
  const supA = await user('Sup A', 'SUPERVISOR');
  const room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 101', type: 'ROOM', qrCode: `OLDTK${tag.toUpperCase()}` } });
  const daysAgo = (n) => new Date(Date.now() - n * 86400000);
  const ticket = (title, status, createdAt, assignedToId = null) =>
    prisma.ticket.create({ data: { orgId: org.id, locationId: room.id, title, status, assignedToId, createdAt } });
  oldPool = await ticket('Leaking tap, nobody picked up', 'OPEN', daysAgo(40));
  oldMine = await ticket('Broken bin, still being fixed', 'IN_PROGRESS', daysAgo(40), supA.id);
  oldDone = await ticket('Old resolved spill', 'RESOLVED', daysAgo(40), supA.id);
  freshDone = await ticket('Recent resolved spill', 'RESOLVED', daysAgo(2), supA.id);
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `oldtk-other-${tag}` } });
  otherAdminToken = sign(await user('Other Admin', 'ADMIN', other.id));
  adminToken = sign(admin);
  supToken = sign(supA);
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

test('supervisor page list (/tickets?limit=100) still shows open and in-progress tickets older than 30 days', { skip }, async () => {
  const res = await call(supToken, '/api/tickets?limit=100');
  assert.equal(res.statusCode, 200, res.body);
  const got = ids(res);
  assert.ok(got.includes(oldPool.id), 'old unassigned OPEN ticket is in the list the Pool tab is built from');
  assert.ok(got.includes(oldMine.id), 'old IN_PROGRESS ticket of this supervisor is in the list');
  assert.equal(res.json().unassignedCount, 1, 'Pool badge and list agree');
  assert.ok(!got.includes(oldDone.id), 'old resolved ticket stays outside the 30-day default window');
  assert.ok(got.includes(freshDone.id));
});

test('supervisor pool list (?pool=unassigned) shows an old unassigned open ticket', { skip }, async () => {
  const res = await call(supToken, '/api/tickets?pool=unassigned');
  assert.deepEqual(ids(res), [oldPool.id]);
});

test('admin "All Status" list shows old active tickets, still hides old closed ones', { skip }, async () => {
  const res = await call(adminToken, '/api/tickets?page=1&limit=20');
  const got = ids(res);
  assert.ok(got.includes(oldPool.id));
  assert.ok(got.includes(oldMine.id));
  assert.ok(!got.includes(oldDone.id));
  assert.equal(res.json().total, 3);
});

test('search together with the default window still finds an old open ticket', { skip }, async () => {
  const res = await call(supToken, '/api/tickets?limit=100&search=leaking');
  assert.deepEqual(ids(res), [oldPool.id]);
});

test('another hospital\'s admin sees none of them', { skip }, async () => {
  const res = await call(otherAdminToken, '/api/tickets?limit=100');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(ids(res), []);
});

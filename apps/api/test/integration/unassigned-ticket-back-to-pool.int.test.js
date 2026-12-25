'use strict';

// Bug T3: when an admin un-assigned an In Progress ticket, it stayed In Progress with nobody
// on it. Supervisors only see (and can pick up) Open tickets without an assignee, so the
// ticket was lost to all of them.
// Scenario: Supervisor A picked up a ticket, then went home sick. The admin opens Edit, sets
// "Assign to" back to Unassigned (status still In Progress) and saves, expecting the ticket
// to go back to the pool for Supervisor B.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, orgId, room, supA, supB, adminToken, supBToken, otherAdminToken;
const call = (token, method, url, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
const sign = (user) => require('jsonwebtoken').sign({ userId: user.id, orgId: user.orgId, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
const pickedUpBy = (sup) => prisma.ticket.create({ data: { orgId, locationId: room.id, title: 'Spill near bed 4', status: 'IN_PROGRESS', assignedToId: sup.id } });
// What the admin's Edit form sends: every field, "Unassigned" as null.
const editForm = (t, assignedToId) => ({ status: t.status, priority: t.priority, assignedToId });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Pool Hospital', slug: `pool-${tag}` } });
  orgId = org.id;
  const user = (name, role, o = orgId) => prisma.user.create({ data: { orgId: o, name, role, email: `${name.replace(/ /g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
  const admin = await user('Admin', 'ADMIN');
  supA = await user('Sup A', 'SUPERVISOR');
  supB = await user('Sup B', 'SUPERVISOR');
  room = await prisma.location.create({ data: { orgId, name: 'Ward 101', type: 'ROOM', qrCode: `POOL${tag.toUpperCase()}` } });
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `pool-other-${tag}` } });
  otherAdminToken = sign(await user('Other Admin', 'ADMIN', other.id));
  adminToken = sign(admin);
  supBToken = sign(supB);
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

test('an In Progress ticket the admin un-assigns goes back to the pool, and another supervisor picks it up', { skip }, async () => {
  const t = await pickedUpBy(supA);
  const res = await call(adminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, null));
  assert.equal(res.statusCode, 200, res.body);

  const pool = (await call(supBToken, 'GET', '/api/tickets?pool=unassigned')).json();
  assert.ok(pool.tickets.some((x) => x.id === t.id), 'Supervisor B sees it in the pool');
  const pickup = await call(supBToken, 'POST', `/api/tickets/${t.id}/pickup`, {});
  assert.equal(pickup.statusCode, 200, pickup.body);
  assert.equal(pickup.json().assignedToId, supB.id);
  assert.equal(pickup.json().status, 'IN_PROGRESS');
});

test('re-assigning an In Progress ticket to another supervisor keeps it In Progress, as before', { skip }, async () => {
  const t = await pickedUpBy(supA);
  const res = await call(adminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, supB.id));
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'IN_PROGRESS');
  assert.equal(res.json().assignedToId, supB.id);
});

test('another hospital\'s admin cannot un-assign it', { skip }, async () => {
  const t = await pickedUpBy(supA);
  const res = await call(otherAdminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, null));
  assert.equal(res.statusCode, 404);
  const after = await prisma.ticket.findUnique({ where: { id: t.id } });
  assert.equal(after.assignedToId, supA.id);
  assert.equal(after.status, 'IN_PROGRESS');
});

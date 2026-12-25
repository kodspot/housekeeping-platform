'use strict';

// Bug T4: tickets of a deactivated supervisor got stuck. The admin's Edit form sends the
// current assignee back with every save, and the server checked it as if it were a new
// assignment, so changing only the priority or status failed with "Assignee not found or
// not a supervisor".
// Scenario: Supervisor A leaves and the admin deactivates the account. One of A's tickets
// becomes urgent; the admin opens Edit, sets Priority to High and saves.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, orgId, room, supA, supB, otherSup, adminToken, otherAdminToken;
const call = (token, method, url, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
const sign = (user) => require('jsonwebtoken').sign({ userId: user.id, orgId: user.orgId, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
const ticketOf = (sup) => prisma.ticket.create({ data: { orgId, locationId: room.id, title: 'Tap leaking', status: 'IN_PROGRESS', assignedToId: sup.id } });
// What the admin's Edit form sends: every field, the assignee as it is shown.
const editForm = (t, changes) => ({ status: t.status, priority: t.priority, assignedToId: t.assignedToId, ...changes });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Leaver Hospital', slug: `leaver-${tag}` } });
  orgId = org.id;
  const user = (name, role, o = orgId) => prisma.user.create({ data: { orgId: o, name, role, email: `${name.replace(/ /g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
  adminToken = sign(await user('Admin', 'ADMIN'));
  supA = await user('Sup A', 'SUPERVISOR');
  supB = await user('Sup B', 'SUPERVISOR');
  room = await prisma.location.create({ data: { orgId, name: 'Ward 2', type: 'ROOM', qrCode: `LEAVER${tag.toUpperCase()}` } });
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `leaver-other-${tag}` } });
  otherAdminToken = sign(await user('Other Admin', 'ADMIN', other.id));
  otherSup = await user('Other Sup', 'SUPERVISOR', other.id);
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

test('the admin can change the priority of a deactivated supervisor\'s ticket, then hand it to another supervisor', { skip }, async () => {
  const t = await ticketOf(supA);
  await prisma.user.update({ where: { id: supA.id }, data: { isActive: false } });

  const edit = await call(adminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, { priority: 'HIGH' }));
  assert.equal(edit.statusCode, 200, edit.body);
  assert.equal(edit.json().priority, 'HIGH');
  assert.equal(edit.json().assignedToId, supA.id, 'the assignee is left as it was');

  const handOver = await call(adminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, { priority: 'HIGH', assignedToId: supB.id }));
  assert.equal(handOver.statusCode, 200, handOver.body);
  assert.equal(handOver.json().assignedToId, supB.id);
});

test('a new assignment is still checked: not to a deactivated supervisor, not to another hospital\'s', { skip }, async () => {
  const t = await ticketOf(supB);
  const leaver = await prisma.user.create({ data: { orgId, name: 'Leaver', role: 'SUPERVISOR', isActive: false, email: `leaver-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x' } });
  const toLeaver = await call(adminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, { assignedToId: leaver.id }));
  assert.equal(toLeaver.statusCode, 400);
  const toOther = await call(adminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, { assignedToId: otherSup.id }));
  assert.equal(toOther.statusCode, 400);
  assert.equal((await prisma.ticket.findUnique({ where: { id: t.id } })).assignedToId, supB.id);
});

test('another hospital\'s admin cannot edit the ticket', { skip }, async () => {
  const t = await ticketOf(supB);
  const res = await call(otherAdminToken, 'PATCH', `/api/tickets/${t.id}`, editForm(t, { priority: 'URGENT' }));
  assert.equal(res.statusCode, 404);
  assert.equal((await prisma.ticket.findUnique({ where: { id: t.id } })).priority, 'NORMAL');
});

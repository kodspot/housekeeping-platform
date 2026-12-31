'use strict';

// BUGS.md R12: lists sorted by one number left equal entries in database order, so two rooms
// with the same count could swap places between page loads (and, where the list is cut to a
// top 10, which rooms appear could change). Seen 2026-12-24 as a failed saved-answer check in
// CI on a change that touched no app code. Equal entries are now ordered by name.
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
const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);

// A hospital with two rooms, each with two tickets, created in the given order of rooms.
async function hospital(order) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Order Hospital', slug: `order-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  for (const name of order) {
    const room = await prisma.location.create({ data: { orgId: org.id, name, type: 'ROOM', qrCode: `OR${tag.toUpperCase()}${name.slice(-1)}` } });
    await prisma.cleaningSchedule.create({ data: { orgId: org.id, locationId: room.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
    for (let i = 0; i < 2; i++) await prisma.ticket.create({ data: { orgId: org.id, locationId: room.id, title: `${name} ticket ${i}` } });
  }
  return require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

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
after(async () => { if (app) await app.close(); if (prisma) await prisma.$disconnect(); });

// Whichever room was created first, the answer is the same.
for (const order of [['Room A', 'Room B'], ['Room B', 'Room A']]) {
  test(`analytics report: equal rooms come in name order (rooms created ${order.join(' then ')})`, { skip }, async () => {
    const token = await hospital(order);
    const res = await app.inject({ method: 'GET', url: `/api/analytics/report?from=${today}&to=${today}`, headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200, res.body);
    const r = res.json();
    assert.deepEqual(r.ticketStats.topLocations ? r.ticketStats.topLocations.map((l) => l.name) : (r.ticketStats.byLocation || r.ticketLocations).map((l) => l.name), ['Room A', 'Room B'], 'tickets by room');
    assert.deepEqual(r.locationBreakdown.map((l) => l.name), ['Room A', 'Room B'], 'rooms by completion');
  });
}

// Room history: cleanings (and tickets) with exactly the same time must come in one fixed
// order. Seen 2026-12-24 as a saved-answer check failing once when all tests ran together.
test('room history: records with the same time come in the same order every time', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'History Hospital', slug: `hist-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const room = await prisma.location.create({ data: { orgId: org.id, name: 'Room H', type: 'ROOM', qrCode: `OH${tag.toUpperCase()}` } });
  const when = new Date(Date.now() - 3600000);
  // Ids chosen so that id order is the reverse of the order they are stored in.
  const ids = ['ffffffff', 'cccccccc', 'aaaaaaaa'].map((p) => `${p}-${crypto.randomUUID().slice(9)}`);
  for (const [i, id] of ids.entries()) {
    await prisma.cleaningRecord.create({ data: { id, orgId: org.id, locationId: room.id, supervisorId: sup.id, shift: ['MORNING', 'AFTERNOON', 'EVENING'][i], cleanedAt: when } });
  }
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const res = await app.inject({ method: 'GET', url: `/api/analytics/room/${room.id}/history?days=2`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().recentRecords.map((r) => r.id), [...ids].sort());
});

// The worker names of one cleaning came in database order, which can differ between runs (seen
// 2026-12-28 as the room-history saved answer failing once in CI on a docs-only change). They
// now come in name order. Workers created and linked in the reverse of name order.
test('room history: the workers of one cleaning come in name order', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Names Hospital', slug: `names-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: 'Ravi', email: `sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const room = await prisma.location.create({ data: { orgId: org.id, name: 'Room W', type: 'ROOM', qrCode: `OW${tag.toUpperCase()}` } });
  const workers = [];
  for (const name of ['Zara', 'Meena', 'Asha']) workers.push(await prisma.worker.create({ data: { orgId: org.id, name } }));
  await prisma.cleaningRecord.create({ data: { orgId: org.id, locationId: room.id, supervisorId: sup.id, shift: 'MORNING', cleanedAt: new Date(Date.now() - 3600000), workers: { connect: workers.map((w) => ({ id: w.id })) } } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const res = await app.inject({ method: 'GET', url: `/api/analytics/room/${room.id}/history?days=2`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  const names = res.json().recentRecords[0].workers.map((w) => (typeof w === 'string' ? w : w.name));
  assert.deepEqual(names, ['Asha', 'Meena', 'Zara']);
});

// Worker list: workers created at the same moment (bulk "add several at once") or with the same
// count came in database order, so paging could repeat or skip a worker (BUGS.md H40 L7) and a
// saved comparison failed once in CI. Equal entries now come in id order for every sort.
test('worker list: equal entries keep one order across pages, for every sort', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Tie Hospital', slug: `tie-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const at = new Date();
  // Same name, department, time and count; ids chosen so that id order is the reverse of storage order.
  const ids = ['ffffffff', 'cccccccc', 'aaaaaaaa'].map((p) => `${p}-${crypto.randomUUID().slice(9)}`);
  for (const id of ids) await prisma.worker.create({ data: { id, orgId: org.id, name: 'Same Name', department: 'Ward', createdAt: at } });
  const token = require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  for (const sort of ['name', 'name-desc', 'newest', 'oldest', 'dept', 'cleanings']) {
    const seen = [];
    for (const page of [1, 2, 3]) {
      const res = await app.inject({ method: 'GET', url: `/api/workers?limit=1&page=${page}&sort=${sort}`, headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.statusCode, 200, res.body);
      const b = res.json();
      seen.push(...(b.workers || b.data || b).map((w) => w.id));
    }
    assert.deepEqual(seen, [...ids].sort(), `sort=${sort}`);
  }
});

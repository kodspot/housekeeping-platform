'use strict';

// Bug T8 (server part). Nursing report alerts in the supervisors' bell stayed unread after the
// ticket was fixed (only complaint and assignment alerts were cleared), and a guest's "Not
// resolved" gave the supervisor who had fixed it two alerts: the one for every supervisor and
// "Guest rejected your resolution".
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, photo, orgId, room, admin, supA, supB;
const tokens = {};
const call = (user, method, url, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${tokens[user.id]}` } });

function resolveForm() {
  const boundary = `----bell${crypto.randomUUID()}`;
  return {
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nDone\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="fixed.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`)
    ]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
  };
}
const resolve = (user, id) => {
  const form = resolveForm();
  return app.inject({ method: 'POST', url: `/api/tickets/${id}/resolve`, payload: form.payload, headers: { ...form.headers, authorization: `Bearer ${tokens[user.id]}` } });
};

// The bell rows public.js writes when a nurse reports a problem (admins and every supervisor).
async function nursingTicket(over = {}) {
  const t = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: 'Spill — Ward 7', source: 'NURSING', status: 'IN_PROGRESS', assignedToId: supA.id, ...over } });
  await prisma.notification.createMany({ data: [admin, supA, supB].map((u) => ({ orgId, userId: u.id, type: 'nursing_complaint', title: 'Nursing report (HIGH)', entityId: t.id })) });
  return t;
}
const unreadFor = (user, entityId) => prisma.notification.count({ where: { userId: user.id, entityId, isRead: false } });

// Notifications are written after the answer is sent; wait for them.
async function until(check) {
  for (let i = 0; i < 50; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 40)); }
}

before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Bell Hospital', slug: `bell-${tag}`, enabledModules: ['hk', 'complaints', 'nursing'] } });
  orgId = org.id;
  const user = async (name, role) => {
    const u = await prisma.user.create({ data: { orgId, name, role, email: `${name.replace(/ /g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
    tokens[u.id] = require('jsonwebtoken').sign({ userId: u.id, orgId, role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return u;
  };
  admin = await user('Admin', 'ADMIN');
  supA = await user('Sup A', 'SUPERVISOR');
  supB = await user('Sup B', 'SUPERVISOR');
  room = await prisma.location.create({ data: { orgId, name: 'Ward 7', type: 'ROOM', qrCode: `BELL${tag.toUpperCase()}` } });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
  if (fakeS3) fakeS3.close();
});

test('a nursing report fixed by its supervisor no longer shows unread in the supervisors\' bells', { skip }, async () => {
  const t = await nursingTicket();
  const res = await resolve(supA, t.id);
  assert.equal(res.statusCode, 200, res.body);
  await until(async () => (await unreadFor(supA, t.id)) === 0 && (await unreadFor(supB, t.id)) === 0);
  assert.equal(await unreadFor(supA, t.id), 0, 'the supervisor who fixed it');
  assert.equal(await unreadFor(supB, t.id), 0, 'the other supervisors');
  assert.equal(await prisma.notification.count({ where: { userId: admin.id, entityId: t.id, type: 'nursing_complaint', isRead: false } }), 1, 'admins keep theirs, as for complaints');
});

test('a nursing report the admin closes no longer shows unread in the supervisors\' bells', { skip }, async () => {
  const t = await nursingTicket();
  const res = await call(admin, 'PATCH', `/api/tickets/${t.id}`, { status: 'CLOSED' });
  assert.equal(res.statusCode, 200, res.body);
  await until(async () => (await unreadFor(supB, t.id)) === 0);
  assert.equal(await unreadFor(supB, t.id), 0);
});

test('an old unread nursing alert for a closed ticket stops counting in the supervisor\'s bell', { skip }, async () => {
  const t = await nursingTicket({ status: 'CLOSED' });
  const before = await unreadFor(supB, t.id);
  assert.equal(before, 1);
  const res = await call(supB, 'GET', '/api/notifications/unread-count');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await unreadFor(supB, t.id), 0);
});

test('a guest\'s "Not resolved" alerts the supervisor who fixed it once, and every other supervisor once', { skip }, async () => {
  const t = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: 'Bad smell', source: 'PUBLIC', status: 'IN_PROGRESS', assignedToId: supA.id } });
  const fixed = await resolve(supA, t.id);
  assert.equal(fixed.statusCode, 200, fixed.body);
  const reviewToken = fixed.json().reviewUrl.split('/review/')[1];
  const reject = await app.inject({ method: 'POST', url: `/api/public/review/${reviewToken}`, payload: { action: 'REJECT', note: 'Still smells' } });
  assert.equal(reject.statusCode, 200, reject.body);
  const rejected = (user) => prisma.notification.findMany({ where: { userId: user.id, entityId: t.id, type: 'ticket_review_rejected' }, select: { title: true } });
  await until(async () => (await rejected(supA)).length >= 1 && (await rejected(supB)).length >= 1 && (await rejected(admin)).length >= 1);
  await new Promise((r) => setTimeout(r, 200)); // a second alert, if any, would be written by now
  const mine = await rejected(supA);
  assert.equal(mine.length, 1, `one alert for the supervisor who fixed it: ${JSON.stringify(mine)}`);
  assert.match(mine[0].title, /rejected your resolution/);
  assert.equal((await rejected(supB)).length, 1, 'the other supervisor');
  assert.equal((await rejected(admin)).length, 1, 'the admin');
});

'use strict';

// Bug T7: a ticket fixed again after a guest rejected the first fix listed both crews as
// having resolved it. A new resolution replaces the photo, the note and the time of the old
// one, but the workers were added to the old list.
// Scenario: Supervisor A resolves a patient's complaint with Ravi. The patient taps "Not
// Resolved". Supervisor B picks it up again and fixes it with Sita. The ticket, and the
// workers' own pages, should show Sita as the one who resolved it, not Ravi.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, photo, orgId, room, supA, supB, ravi, sita;
const tokens = {};
const call = (user, method, url, payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${tokens[user.id]}` } });

function resolveForm(workerIds) {
  const boundary = `----crew${crypto.randomUUID()}`;
  const field = (k, v) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  const parts = [field('note', 'Mopped and dried')];
  if (workerIds) parts.push(field('workerIds', JSON.stringify(workerIds)));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="fixed.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const resolve = (user, id, workerIds) => {
  const form = resolveForm(workerIds);
  return app.inject({ method: 'POST', url: `/api/tickets/${id}/resolve`, payload: form.payload, headers: { ...form.headers, authorization: `Bearer ${tokens[user.id]}` } });
};
const crewOf = async (id) => (await prisma.ticket.findUnique({ where: { id }, include: { resolvedWorkers: true } })).resolvedWorkers.map((w) => w.name).sort();

// Supervisor A fixes it with Ravi; the patient rejects the fix; Supervisor B picks it up again.
async function rejectedOnce() {
  const t = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: 'Bad smell', source: 'PUBLIC', status: 'IN_PROGRESS', assignedToId: supA.id } });
  const first = await resolve(supA, t.id, [ravi.id]);
  assert.equal(first.statusCode, 200, first.body);
  const reviewToken = first.json().reviewUrl.split('/review/')[1];
  const reject = await app.inject({ method: 'POST', url: `/api/public/review/${reviewToken}`, payload: { action: 'REJECT', note: 'Still smells' } });
  assert.equal(reject.statusCode, 200, reject.body);
  const pickup = await call(supB, 'POST', `/api/tickets/${t.id}/pickup`, {});
  assert.equal(pickup.statusCode, 200, pickup.body);
  return t;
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
  const org = await prisma.organization.create({ data: { name: 'Crew Hospital', slug: `crew-${tag}` } });
  orgId = org.id;
  const supervisor = async (name) => {
    const u = await prisma.user.create({ data: { orgId, name, role: 'SUPERVISOR', email: `${name.replace(/ /g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
    tokens[u.id] = require('jsonwebtoken').sign({ userId: u.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return u;
  };
  supA = await supervisor('Sup A');
  supB = await supervisor('Sup B');
  ravi = await prisma.worker.create({ data: { orgId, name: 'Ravi' } });
  sita = await prisma.worker.create({ data: { orgId, name: 'Sita' } });
  room = await prisma.location.create({ data: { orgId, name: 'Ward 3', type: 'ROOM', qrCode: `CREW${tag.toUpperCase()}` } });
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

test('the crew of the second fix replaces the crew whose fix the patient rejected', { skip }, async () => {
  const t = await rejectedOnce();
  const second = await resolve(supB, t.id, [sita.id]);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(second.json().resolvedWorkers.map((w) => w.name), ['Sita']);
  assert.deepEqual(await crewOf(t.id), ['Sita']);
});

test('a second fix with no workers ticked no longer names the rejected crew', { skip }, async () => {
  const t = await rejectedOnce();
  const second = await resolve(supB, t.id, null);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(await crewOf(t.id), []);
});

test('another hospital\'s worker cannot be named as the crew', { skip }, async () => {
  const t = await rejectedOnce();
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `crew-other-${crypto.randomUUID().slice(0, 8)}` } });
  const outsider = await prisma.worker.create({ data: { orgId: other.id, name: 'Outsider' } });
  const res = await resolve(supB, t.id, [outsider.id]);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(await crewOf(t.id), ['Ravi'], 'nothing changed');
});

test('a hand-made workerIds that is not a list is ignored, not a server error', { skip }, async () => {
  const t = await rejectedOnce();
  const second = await resolve(supB, t.id, {}); // sent as '{}': valid JSON, not a list
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(await crewOf(t.id), []);
});

test('a first fix still records its crew, as before', { skip }, async () => {
  const t = await prisma.ticket.create({ data: { orgId, locationId: room.id, title: 'Spill', status: 'IN_PROGRESS', assignedToId: supA.id } });
  const res = await resolve(supA, t.id, [ravi.id, sita.id]);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await crewOf(t.id), ['Ravi', 'Sita']);
});

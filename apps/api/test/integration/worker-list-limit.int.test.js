'use strict';

// The cleaning screen's worker picker and Work Shifts > Assign Workers ask for
// /workers?limit=500 (bug A15: the server stopped at 100, so a hospital with more
// workers lost the rest from both lists).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, A, B;

async function seedHospital(label, nWorkers) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: `${label} ${tag} Hospital`, slug: `wlist-${label.toLowerCase()}-${tag}` } });
  const user = (role) => prisma.user.create({ data: { orgId: org.id, name: `${label} ${role}`, email: `${role.toLowerCase()}-${tag}@example.invalid`, passwordHash: 'x', role } });
  const users = [await user('ADMIN'), await user('SUPERVISOR')];
  await prisma.worker.createMany({ data: Array.from({ length: nWorkers }, (_, i) => ({ orgId: org.id, name: `${label}${tag} Worker ${String(i).padStart(3, '0')}` })) });
  const jwt = require('jsonwebtoken');
  const tokens = Object.fromEntries(users.map((u) => [u.role, jwt.sign({ userId: u.id, orgId: org.id, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' })]));
  return { tag, tokens };
}

async function list(hospital, role, query) {
  const res = await app.inject({ method: 'GET', url: `/api/workers${query}`, headers: { authorization: `Bearer ${hospital.tokens[role]}` } });
  assert.equal(res.statusCode, 200, res.body);
  return { body: res.json(), text: res.body };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A', 120);
  B = await seedHospital('B', 3);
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

test('a hospital with 120 workers gets all of them when a page asks for 500', { skip }, async () => {
  for (const role of ['ADMIN', 'SUPERVISOR']) {
    const { body, text } = await list(A, role, '?limit=500&active=true');
    assert.equal(body.workers.length, 120, `${role}: workers returned`);
    assert.equal(body.total, 120);
    assert.equal(body.limit, 500);
    assert.equal(body.totalPages, 1);
    assert.ok(!text.includes(B.tag), `${role}: another hospital's workers must never appear`);
  }
  // Another hospital asking the same gets only its own three.
  const { body } = await list(B, 'ADMIN', '?limit=500&active=true');
  assert.deepEqual(body.workers.map((w) => w.name.startsWith(`B${B.tag}`)), [true, true, true]);
  // The largest page is 1000 workers.
  assert.equal((await list(A, 'ADMIN', '?limit=5000')).body.limit, 1000);
});

test('the default page and paging stay as they were', { skip }, async () => {
  const first = (await list(A, 'ADMIN', '')).body;
  assert.equal(first.workers.length, 25);
  assert.equal(first.limit, 25);
  assert.equal(first.totalPages, 5);
  assert.equal(first.workers[0].name, `A${A.tag} Worker 000`);
  const last = (await list(A, 'ADMIN', '?page=5&limit=25')).body;
  assert.equal(last.workers.length, 20);
  assert.equal(last.workers[19].name, `A${A.tag} Worker 119`);
  assert.equal((await list(A, 'ADMIN', '?limit=0')).body.limit, 25);
});

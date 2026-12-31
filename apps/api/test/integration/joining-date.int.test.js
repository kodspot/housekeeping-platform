'use strict';

// Joining date (owner 2026-12-30). A person added without one was counted from the 1st of the
// month: added on the 20th, the 1st to the 19th showed as absences or used-up offs. A new
// person now joins today unless another date is given; people who already have none are not
// changed silently: the admin sees how many there are and can give each the day it was added.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const today = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
let prisma, app, A, B;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${tag}` } });
  const orgId = org.id;
  const mk = (role) => prisma.user.create({ data: { orgId, name: `${name} ${role}`, role, email: `${role}-${tag}@example.invalid`.toLowerCase(), passwordHash: 'x' } });
  const admin = await mk('ADMIN'), sup = await mk('SUPERVISOR');
  const sign = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, admin, tokens: { admin: sign(admin), sup: sign(sup) } };
}
const call = (token, method, url, payload) => app.inject({ method, url: '/api/' + url, payload, headers: { authorization: `Bearer ${token}` } });
const joined = async (id) => { const w = await prisma.worker.findUnique({ where: { id }, select: { dateOfJoin: true } }); return w.dateOfJoin ? w.dateOfJoin.toISOString() : null; };

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  A = await hospital('Join A');
  B = await hospital('Join B');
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
});

test('a person added without a joining date joins today; a date that is given is kept', { skip }, async () => {
  const plain = await call(A.tokens.admin, 'POST', 'workers', { name: 'Asha New' });
  assert.equal(plain.statusCode, 200, plain.body);
  assert.equal(await joined(plain.json().id), today() + 'T00:00:00.000Z');
  const dated = await call(A.tokens.admin, 'POST', 'workers', { name: 'Ravi Dated', dateOfJoin: '2026-03-15' });
  assert.equal(await joined(dated.json().id), '2026-03-15T00:00:00.000Z');
  const many = await call(A.tokens.admin, 'POST', 'workers/bulk', { workers: [{ name: 'Bulk One' }, { name: 'Bulk Two' }] });
  assert.ok(many.statusCode < 300, many.body);
  const bulk = await prisma.worker.findMany({ where: { orgId: A.orgId, name: { startsWith: 'Bulk' } }, select: { dateOfJoin: true } });
  assert.deepEqual(bulk.map(w => w.dateOfJoin.toISOString()), [today() + 'T00:00:00.000Z', today() + 'T00:00:00.000Z']);
  // So the month counts the new person from today: no absence for the days before.
  const first = today().slice(0, 8) + '01';
  const row = (await call(A.tokens.admin, 'GET', `attendance/report?from=${first}&to=${today()}`)).json().workers.find(w => w.worker.name === 'Asha New');
  assert.deepEqual([row.absent, row.autoAbsent], [0, 0]);
});

test('people who already have no joining date: the list says how many, and one step gives each the day it was added', { skip }, async () => {
  const made = new Date('2026-11-09T20:00:00Z'); // 10 November, 1:30 in the night, India time
  const old = await prisma.worker.create({ data: { orgId: A.orgId, name: 'Old Nodate', createdAt: made } });
  const supStaff = await prisma.worker.create({ data: { orgId: A.orgId, name: 'Sup Nodate', type: 'SUPERVISOR', createdAt: made } });
  const gone = await prisma.worker.create({ data: { orgId: A.orgId, name: 'Left Nodate', isActive: false, createdAt: made } });
  const theirs = await prisma.worker.create({ data: { orgId: B.orgId, name: 'Other Nodate', createdAt: made } });
  const kept = await prisma.worker.findFirst({ where: { orgId: A.orgId, name: 'Ravi Dated' } });

  assert.equal((await call(A.tokens.admin, 'GET', 'workers?limit=5')).json().withoutJoinDate, 2, 'active people only: the worker and the supervisor\'s staff record');
  assert.equal((await call(A.tokens.sup, 'POST', 'workers/join-dates', {})).statusCode, 403, 'not a supervisor\'s step');
  assert.equal(await joined(old.id), null);

  const res = await call(A.tokens.admin, 'POST', 'workers/join-dates', {});
  assert.deepEqual([res.statusCode, res.json()], [200, { updated: 2 }], 'the people the list counted');
  for (const w of [old, supStaff]) assert.equal(await joined(w.id), '2026-11-10T00:00:00.000Z', 'the India day the record was made');
  assert.equal(await joined(gone.id), null, 'a person who has left is not touched');
  assert.equal(await joined(kept.id), '2026-03-15T00:00:00.000Z', 'a date already entered is never changed');
  assert.equal(await joined(theirs.id), null, 'another hospital\'s people are not touched');
  assert.equal((await call(A.tokens.admin, 'GET', 'workers?limit=5')).json().withoutJoinDate, 0);
  const log = await prisma.auditLog.findFirst({ where: { orgId: A.orgId, action: 'join_dates_filled' } });
  assert.deepEqual([log.actorId, log.newValue.count], [A.admin.id, 2]);
  assert.equal((await call(A.tokens.admin, 'POST', 'workers/join-dates', {})).json().updated, 0, 'nothing left to do: nothing recorded');
  assert.equal(await prisma.auditLog.count({ where: { orgId: A.orgId, action: 'join_dates_filled' } }), 1);
  assert.equal((await call(B.tokens.admin, 'GET', 'workers?limit=5')).json().withoutJoinDate, 1);
});

// Review, 30 Dec.
test('review: a supervisor added without a date joins today on both records; an edit with the date left empty does not erase it', { skip }, async () => {
  const made = await call(A.tokens.admin, 'POST', 'supervisors', { name: 'Meena Sup', email: `meena-${crypto.randomUUID().slice(0, 8)}@example.invalid`, password: 'Str0ng!Passw0rd#27' });
  assert.ok(made.statusCode < 300, made.body);
  const id = made.json().id;
  const staff = () => prisma.worker.findFirst({ where: { linkedUserId: id }, select: { id: true, dateOfJoin: true, phone: true } });
  const login = () => prisma.user.findUnique({ where: { id }, select: { dateOfJoin: true } });
  assert.deepEqual([(await login()).dateOfJoin.toISOString(), (await staff()).dateOfJoin.toISOString()], [today() + 'T00:00:00.000Z', today() + 'T00:00:00.000Z']);
  // A login that never had a date (made before this change): its form sends the date empty.
  await prisma.user.update({ where: { id }, data: { dateOfJoin: null } });
  const edit = await call(A.tokens.admin, 'PATCH', 'supervisors/' + id, { phone: '9000000001', dateOfJoin: '' });
  assert.ok(edit.statusCode < 300, edit.body);
  assert.deepEqual([(await staff()).phone, (await staff()).dateOfJoin.toISOString()], ['9000000001', today() + 'T00:00:00.000Z']);
  // A date that is entered is taken on both.
  await call(A.tokens.admin, 'PATCH', 'supervisors/' + id, { dateOfJoin: '2026-02-01' });
  assert.deepEqual([(await login()).dateOfJoin.toISOString(), (await staff()).dateOfJoin.toISOString()], ['2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z']);
});

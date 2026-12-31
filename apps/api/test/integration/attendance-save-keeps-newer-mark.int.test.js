'use strict';

// An old page must not undo a newer mark, and who may correct a mark (owner 2026-12-30).
// Scenario: Meena opened her Attendance list while Ravi had no mark. Then the admin (or another
// supervisor) marked Ravi Absent. Meena adds Nina and taps Save without refreshing: her page
// still shows Ravi unsaved with the default Present, and sends him.
//   Before: Ravi became Present again, recorded by Meena.
//   Now: each mark says what the page last showed (`was`); a mark changed since is kept, and
//   the answer says so (`kept`), so the page can tell her.
// The correction rule: a supervisor corrects a supervisor-made mark, for today or yesterday,
// with a reason, and the old value is kept in the history; a mark set by the admin is locked.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const indiaDay = (back) => new Date(Date.now() + 5.5 * 3600000 - back * 86400000).toISOString().slice(0, 10);
const TODAY = indiaDay(0);
let prisma, app, h, other;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name, slug: `${name.toLowerCase()}-${tag}` } });
  const orgId = org.id;
  const jwt = require('jsonwebtoken');
  const user = async (userName, role) => {
    const u = await prisma.user.create({ data: { orgId, name: userName, role, email: `${userName.toLowerCase()}-${tag}@example.invalid`, passwordHash: 'x' } });
    return { id: u.id, token: jwt.sign({ userId: u.id, orgId, role }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  };
  const [admin, meena, sunil] = [await user('Admin', 'ADMIN'), await user('Meena', 'SUPERVISOR'), await user('Sunil', 'SUPERVISOR')];
  const ravi = await prisma.worker.create({ data: { orgId, name: 'Ravi' } });
  const nina = await prisma.worker.create({ data: { orgId, name: 'Nina' } });
  return { orgId, admin, meena, sunil, ravi, nina };
}

const call = (method, url, token, payload) => app.inject({ method, url: '/api' + url, headers: { authorization: `Bearer ${token}` }, payload });
const save = (who, records, more = {}) => call('POST', '/attendance/bulk', who.token, { date: TODAY, shift: 'GENERAL', records, ...more });
const markOf = async (worker) => {
  const r = await prisma.attendance.findFirst({ where: { workerId: worker.id }, select: { status: true, source: true, markedBy: { select: { name: true } } } });
  return r && [r.status, r.source, r.markedBy.name];
};

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
  h = await hospital('Newermark');
  other = await hospital('Newermarkother');
});

beforeEach(async () => { if (!skip) await prisma.attendance.deleteMany({ where: { orgId: h.orgId } }); });

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

test('old page: a worker the admin marked Absent meanwhile stays Absent, and the answer says so', { skip }, async () => {
  assert.equal((await save(h.admin, [{ workerId: h.ravi.id, status: 'ABSENT' }])).statusCode, 200);
  const res = await save(h.meena, [{ workerId: h.ravi.id, status: 'PRESENT', was: null }, { workerId: h.nina.id, status: 'PRESENT', was: null }]);
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.deepEqual(await markOf(h.ravi), ['ABSENT', 'admin', 'Admin']);
  assert.deepEqual(await markOf(h.nina), ['PRESENT', 'supervisor', 'Meena']);
  assert.deepEqual(body.kept.map(k => [k.workerId, k.status, k.by]), [[h.ravi.id, 'ABSENT', 'Admin']]);
  assert.deepEqual(Object.keys(body.attendanceIdsByWorker), [h.nina.id], 'no photo is sent to the kept mark');
});

test('old page: the same when another supervisor made the newer mark', { skip }, async () => {
  await save(h.sunil, [{ workerId: h.ravi.id, status: 'ABSENT', was: null }]);
  const res = await save(h.meena, [{ workerId: h.ravi.id, status: 'PRESENT', was: null }]);
  assert.deepEqual(await markOf(h.ravi), ['ABSENT', 'supervisor', 'Sunil']);
  assert.deepEqual(res.json().kept.map(k => [k.status, k.by]), [['ABSENT', 'Sunil']]);
});

test('a supervisor corrects a supervisor\'s mark she can see, with a reason; the history keeps the old value', { skip }, async () => {
  await save(h.sunil, [{ workerId: h.ravi.id, status: 'ABSENT', was: null }]);
  const noReason = await save(h.meena, [{ workerId: h.ravi.id, status: 'PRESENT', was: 'ABSENT' }]);
  assert.equal(noReason.statusCode, 400, noReason.body);
  assert.match(noReason.json().error, /reason/i);
  assert.deepEqual(await markOf(h.ravi), ['ABSENT', 'supervisor', 'Sunil']);

  const res = await save(h.meena, [{ workerId: h.ravi.id, status: 'PRESENT', was: 'ABSENT' }], { reason: 'He came at 10, I saw him' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().kept, []);
  assert.deepEqual(await markOf(h.ravi), ['PRESENT', 'supervisor', 'Meena']);
  await new Promise(r => setTimeout(r, 150)); // the history row is written after the answer
  const log = await prisma.auditLog.findFirst({ where: { orgId: h.orgId, action: 'attendance_marked', actorId: h.meena.id }, orderBy: { createdAt: 'desc' } });
  assert.equal(log.newValue.reason, 'He came at 10, I saw him');
  assert.deepEqual(log.oldValue.records.map(r => [r.workerId, r.status, r.markedBy]), [[h.ravi.id, 'ABSENT', 'Sunil']]);
});

test('a mark set by the admin is locked for supervisors, from a fresh page too', { skip }, async () => {
  await save(h.admin, [{ workerId: h.ravi.id, status: 'ABSENT' }]);
  const res = await save(h.meena, [{ workerId: h.ravi.id, status: 'PRESENT', was: 'ABSENT' }], { reason: 'He is here' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await markOf(h.ravi), ['ABSENT', 'admin', 'Admin']);
  assert.deepEqual(res.json().kept.map(k => [k.status, k.by, k.locked]), [['ABSENT', 'Admin', true]]);
  // The admin can still change it.
  assert.equal((await save(h.admin, [{ workerId: h.ravi.id, status: 'PRESENT' }])).statusCode, 200);
  assert.deepEqual(await markOf(h.ravi), ['PRESENT', 'admin', 'Admin']);
});

test('an older page that does not say what it showed keeps working, but cannot undo the admin', { skip }, async () => {
  await save(h.sunil, [{ workerId: h.ravi.id, status: 'ABSENT' }]);
  assert.equal((await save(h.meena, [{ workerId: h.ravi.id, status: 'PRESENT' }])).statusCode, 200);
  assert.deepEqual(await markOf(h.ravi), ['PRESENT', 'supervisor', 'Meena'], 'as before for a supervisor\'s mark');
  await save(h.admin, [{ workerId: h.ravi.id, status: 'ABSENT' }]);
  const res = await save(h.meena, [{ workerId: h.ravi.id, status: 'PRESENT' }]);
  assert.deepEqual(await markOf(h.ravi), ['ABSENT', 'admin', 'Admin']);
  assert.equal(res.json().kept.length, 1);
});

test('the same mark sent again is left alone and is not reported as kept', { skip }, async () => {
  await save(h.admin, [{ workerId: h.ravi.id, status: 'ABSENT' }]);
  const res = await save(h.meena, [{ workerId: h.ravi.id, status: 'ABSENT', was: 'ABSENT' }]);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().kept, []);
  assert.deepEqual(await markOf(h.ravi), ['ABSENT', 'admin', 'Admin']);
});

test('the single-mark change follows the same rule: any supervisor\'s mark, today or yesterday, never the admin\'s', { skip }, async () => {
  await save(h.sunil, [{ workerId: h.ravi.id, status: 'PRESENT', was: null }]);
  const id = (await prisma.attendance.findFirst({ where: { workerId: h.ravi.id } })).id;
  const bySupervisor = await call('PATCH', '/attendance/' + id, h.meena.token, { status: 'HALF_DAY', halfDayType: 'FIRST_HALF', editReason: 'Left at 1' });
  assert.equal(bySupervisor.statusCode, 200, bySupervisor.body);

  await save(h.admin, [{ workerId: h.ravi.id, status: 'PRESENT' }]);
  const locked = await call('PATCH', '/attendance/' + id, h.meena.token, { status: 'ABSENT', editReason: 'x' });
  assert.equal(locked.statusCode, 403, locked.body);

  const old = await prisma.attendance.create({ data: { orgId: h.orgId, workerId: h.nina.id, markedById: h.sunil.id, date: new Date(indiaDay(3) + 'T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  const tooOld = await call('PATCH', '/attendance/' + old.id, h.meena.token, { status: 'ABSENT', editReason: 'x' });
  assert.equal(tooOld.statusCode, 400, tooOld.body);
  assert.equal((await call('PATCH', '/attendance/' + old.id, h.admin.token, { status: 'ABSENT', editReason: 'payroll check' })).statusCode, 200, 'the admin may correct older days');
});

test('another hospital can neither save nor change these marks', { skip }, async () => {
  await save(h.sunil, [{ workerId: h.ravi.id, status: 'PRESENT', was: null }]);
  const id = (await prisma.attendance.findFirst({ where: { workerId: h.ravi.id } })).id;
  const bulk = await save(other.meena, [{ workerId: h.ravi.id, status: 'ABSENT', was: 'PRESENT' }], { reason: 'x' });
  assert.equal(bulk.statusCode, 400, bulk.body);
  assert.equal((await call('PATCH', '/attendance/' + id, other.admin.token, { status: 'ABSENT' })).statusCode, 404);
  assert.deepEqual(await markOf(h.ravi), ['PRESENT', 'supervisor', 'Sunil']);
});

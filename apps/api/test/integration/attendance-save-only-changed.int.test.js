'use strict';

// Saving attendance touches only new or changed marks (owner decisions 2026-12-30; bug A9).
// A supervisor adding a late worker used to re-save every worker on the list: who recorded
// each earlier mark, its source and its time of change were rewritten. The page now sends
// only new or changed marks; the server also leaves a mark alone when it is sent again exactly
// as saved (an older page kept on a phone still sends everyone).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const TODAY = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); // India's date
const REASON = 'No-selfie reason: camera broken';
let prisma, app, orgId, meena, sunil, outsider, asha, ravi, nina;

const token = (user, org) => require('jsonwebtoken').sign({ userId: user.id, orgId: org, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const save = (user, org, records) => app.inject({
  method: 'POST', url: '/api/attendance/bulk', headers: { authorization: `Bearer ${token(user, org)}` },
  payload: { date: TODAY, shift: 'GENERAL', records }
});
const row = (w) => prisma.attendance.findFirst({ where: { orgId, workerId: w.id }, select: { id: true, status: true, note: true, markedById: true, source: true, updatedAt: true } });

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Save Hospital', slug: `save-${tag}`, attendanceMode: 'semi' } });
  const other = await prisma.organization.create({ data: { name: 'Other Hospital', slug: `save-other-${tag}`, attendanceMode: 'semi' } });
  orgId = org.id;
  const sup = (o, name) => prisma.user.create({ data: { orgId: o, name, role: 'SUPERVISOR', email: `${name.toLowerCase()}-${tag}@example.invalid`, passwordHash: 'x' } });
  [meena, sunil] = [await sup(orgId, 'Meena'), await sup(orgId, 'Sunil')];
  outsider = Object.assign(await sup(other.id, 'Outsider'), { org: other.id });
  const worker = (name) => prisma.worker.create({ data: { orgId, name } });
  [asha, ravi, nina] = [await worker('Asha'), await worker('Ravi'), await worker('Nina')];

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

test('a mark sent again exactly as saved is left alone; the late worker is added', { skip }, async () => {
  const first = await save(meena, orgId, [
    { workerId: asha.id, status: 'PRESENT' },
    { workerId: ravi.id, status: 'PRESENT', note: REASON }
  ]);
  assert.equal(first.statusCode, 200, first.body);
  const [ashaBefore, raviBefore] = [await row(asha), await row(ravi)];
  assert.equal(ashaBefore.markedById, meena.id);

  // An older page: another supervisor adds Nina and sends Asha and Ravi again, unchanged.
  const second = await save(sunil, orgId, [
    { workerId: asha.id, status: 'PRESENT' },
    { workerId: ravi.id, status: 'PRESENT', note: REASON },
    { workerId: nina.id, status: 'PRESENT' }
  ]);
  assert.equal(second.statusCode, 200, second.body);
  assert.deepEqual(await row(asha), ashaBefore, 'Asha: who recorded her, the source and the time are unchanged');
  assert.deepEqual(await row(ravi), raviBefore, 'Ravi: his mark and his no-photo reason are unchanged');
  assert.equal((await row(nina)).markedById, sunil.id);
  // The page still gets every worker's record id (it uploads photos by these).
  assert.deepEqual(Object.keys(second.json().attendanceIdsByWorker).sort(), [asha.id, ravi.id, nina.id].sort());
  assert.equal(second.json().attendanceIdsByWorker[asha.id], ashaBefore.id);
});

test('a real change is saved under the person who made it', { skip }, async () => {
  const res = await save(sunil, orgId, [{ workerId: ravi.id, status: 'ABSENT' }]);
  assert.equal(res.statusCode, 200, res.body);
  const r = await row(ravi);
  assert.deepEqual([r.status, r.markedById, r.note], ['ABSENT', sunil.id, null]);
});

test('another hospital\'s supervisor cannot touch these marks', { skip }, async () => {
  const before = await row(asha);
  const res = await save(outsider, outsider.org, [{ workerId: asha.id, status: 'ABSENT' }]);
  assert.notEqual(res.statusCode, 200, res.body);
  assert.deepEqual(await row(asha), before);
});

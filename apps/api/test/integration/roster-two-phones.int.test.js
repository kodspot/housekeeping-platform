'use strict';

// Bug AA12: one supervisor using two phones. "Save Workers" from a list read earlier replaced the
// list changed on the other phone. What was added and removed on this phone is now applied to the
// list of now. A page from before this change sends no "was": its list still replaces.
//
// Needs a disposable, migrated PostgreSQL database: INTEGRATION_DATABASE_URL=postgresql://...
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
let prisma, app;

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
});
after(async () => { if (skip) return; await app.close(); await prisma.$disconnect(); });

test('both phones\' changes are kept; an old page still replaces the list', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Invented ' + tag, slug: 'phones-' + tag } });
  const orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const floor = await prisma.location.create({ data: { orgId, name: 'Floor', type: 'FLOOR', qrCode: 'TP' + tag.toUpperCase() } });
  const w = {};
  for (const name of ['asha', 'ravi', 'nina', 'ola']) w[name] = (await prisma.worker.create({ data: { orgId, name } })).id;
  const roster = await prisma.dutyRoster.create({ data: { orgId, date: new Date(), shift: 'GENERAL', locationId: floor.id, supervisorId: sup.id, workers: { create: [{ workerId: w.asha }, { workerId: w.ravi }] } } });
  const token = require('jsonwebtoken').sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const put = async (names, was) => {
    const r = await app.inject({ method: 'PUT', url: `/api/duty-roster/${roster.id}/workers`, headers: { authorization: `Bearer ${token}` }, payload: { workerIds: names.map((n) => w[n]), ...(was ? { was: was.map((n) => w[n]) } : {}) } });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    return [body.workers.map((x) => x.worker.name).sort(), !!body.merged];
  };
  const both = ['asha', 'ravi']; // what both phones read in the morning
  assert.deepEqual(await put(['asha', 'ravi', 'nina'], both), [['asha', 'nina', 'ravi'], false], 'phone 1 adds Nina');
  assert.deepEqual(await put(['asha', 'ola'], both), [['asha', 'nina', 'ola'], true], 'phone 2 adds Ola and removes Ravi: Nina stays');
  assert.deepEqual(await put(['asha'], ['asha', 'nina', 'ola']), [['asha'], false], 'nothing changed elsewhere: exactly her list');
  assert.deepEqual(await put(['ravi']), [['ravi'], false], 'a page from before');
});

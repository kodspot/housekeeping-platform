'use strict';

// Bug A18: the admin Attendance screen's floor list ("Floor 1 — Supervisor (workers)") named a
// supervisor once per roster and added up the workers of every roster. A supervisor who opened
// the same floor in two rounds was named twice, and a worker on two rosters counted twice.
// Each supervisor and each worker now counts once per floor. (The page also asked without the
// date, adding up every day of history: e2e/tests/admin-floor-list.spec.js.)
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const DAY = '2026-09-17';
const DAY_BEFORE = '2026-09-16';
let prisma, app, tokenA, tokenB, tokenSupOne;

// One hospital: its admin's token and helpers to add people, floors and rosters.
async function hospital(label) {
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: `${label} Hospital`, slug: `floors-${label.toLowerCase()}-${tag}` } });
  const orgId = org.id;
  const user = (name, role) => prisma.user.create({ data: { orgId, name, role, email: `${name.replace(/\W/g, '')}-${tag}@example.invalid`, passwordHash: 'x' } });
  const admin = await user(`${label} Admin`, 'ADMIN');
  const loc = (name, type, parentId) => prisma.location.create({ data: { orgId, name, type, parentId, qrCode: `AF${tag}${name.replace(/\W/g, '')}`.toUpperCase() } });
  const roster = (sup, floor, date, shift, workers) => prisma.dutyRoster.create({
    data: { orgId, date: new Date(date + 'T00:00:00Z'), shift, locationId: floor.id, supervisorId: sup.id, workers: { create: workers.map((w) => ({ workerId: w.id })) } }
  });
  const tokenOf = (u) => require('jsonwebtoken').sign({ userId: u.id, orgId, role: u.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { orgId, token: tokenOf(admin), tokenOf, user, loc, roster, worker: (name) => prisma.worker.create({ data: { orgId, name } }) };
}

// The floor list as the admin sees it: "Building / Floor" -> [supervisors (sorted), workers].
async function floors(token, query) {
  const res = await app.inject({ method: 'GET', url: `/api/attendance/floors${query}`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body);
  const out = {};
  for (const g of res.json().groups) {
    for (const f of g.floors) out[`${g.building} / ${f.name}`] = [f.supervisorName && f.supervisorName.split(', ').sort().join(', '), f.workerCount];
  }
  return out;
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const { getISTDateStr } = require('../../src/services/attendance-calendar');

  const a = await hospital('A');
  tokenA = a.token;
  const [supOne, supTwo] = [await a.user('Sup One', 'SUPERVISOR'), await a.user('Sup Two', 'SUPERVISOR')];
  tokenSupOne = a.tokenOf(supOne);
  const main = await a.loc('Main', 'BUILDING');
  const [floor1, floor2] = [await a.loc('Floor 1', 'FLOOR', main.id), await a.loc('Floor 2', 'FLOOR', main.id)];
  const [asha, ravi, meena, gita] = [await a.worker('Asha'), await a.worker('Ravi'), await a.worker('Meena'), await a.worker('Gita')];
  // The day: Sup One works floor 1 in the morning and evening rounds (Ravi in both);
  // Sup Two adds Asha to floor 1 in the morning too.
  await a.roster(supOne, floor1, DAY, 'MORNING', [asha, ravi]);
  await a.roster(supOne, floor1, DAY, 'EVENING', [ravi, meena]);
  await a.roster(supTwo, floor1, DAY, 'MORNING', [asha]);
  // The day before: other rosters that must not count.
  await a.roster(supOne, floor1, DAY_BEFORE, 'MORNING', [gita]);
  await a.roster(supTwo, floor2, DAY_BEFORE, 'GENERAL', [gita]);

  const b = await hospital('B');
  tokenB = b.token;
  const annex = await b.loc('Annex', 'BUILDING');
  const wardFloor = await b.loc('Ward Floor', 'FLOOR', annex.id);
  const supB = await b.user('Sup B', 'SUPERVISOR');
  const [kiran, lata, mohan] = [await b.worker('Kiran'), await b.worker('Lata'), await b.worker('Mohan')];
  await b.roster(supB, wardFloor, DAY, 'MORNING', [kiran]);
  // Today and yesterday in India, for the list asked without a date.
  const today = getISTDateStr();
  await b.roster(supB, wardFloor, today, 'GENERAL', [kiran, lata]);
  await b.roster(supB, wardFloor, new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10), 'GENERAL', [mohan]);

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

test('all rounds of a day: each supervisor once, each worker once', { skip }, async () => {
  assert.deepEqual(await floors(tokenA, `?date=${DAY}`), {
    'Main / Floor 1': ['Sup One, Sup Two', 3], // Asha, Ravi, Meena
    'Main / Floor 2': [null, 0]
  });
});

test('one round: a worker on two supervisors\' rosters counts once', { skip }, async () => {
  assert.deepEqual(await floors(tokenA, `?date=${DAY}&shift=MORNING`), {
    'Main / Floor 1': ['Sup One, Sup Two', 2], // Asha, Ravi
    'Main / Floor 2': [null, 0]
  });
});

test('asked without a date: today in India, not every day of history', { skip }, async () => {
  assert.deepEqual(await floors(tokenB, ''), { 'Annex / Ward Floor': ['Sup B', 2] }); // Kiran, Lata
});

test('a supervisor\'s own list is unchanged: one line per own roster of the day', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: `/api/attendance/floors?date=${DAY}`, headers: { authorization: `Bearer ${tokenSupOne}` } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().floors.map((f) => [f.name, f.parentName, f.supervisorName, f.workerCount]), [
    ['Floor 1', 'Main', 'Sup One', 2],
    ['Floor 1', 'Main', 'Sup One', 2]
  ]);
});

test('hospital wall: each admin sees only their own hospital\'s floors and supervisors', { skip }, async () => {
  assert.deepEqual(await floors(tokenB, `?date=${DAY}`), { 'Annex / Ward Floor': ['Sup B', 1] });
  assert.deepEqual(Object.keys(await floors(tokenA, `?date=${DAY}`)), ['Main / Floor 1', 'Main / Floor 2']);
});

'use strict';

// Load check (10 hospitals x 90 days): the worker, supervisor and location lists counted
// cleanings and tickets with Prisma's _count, which Postgres runs as a GROUP BY over the whole
// table, every hospital's rows, on every call (GET /workers took ~1.3 s; the supervisor phone
// asks for it each time a room opens). The counts are now read for the listed rows only.
// The answers must stay byte-identical to the old _count answers, and each hospital's counts
// must be its own.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { rng, seedOrg } = require('./helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app;
const H = {};
let sql = null; // SQL statements seen while recording
const get = (url, h) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${h.token}` } });
async function recordSql(fn) {
  sql = [];
  try { await fn(); return sql; } finally { sql = null; }
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  // The app's client logs SQL to stdout; send it to an event instead so the test can read it.
  const client = require('@prisma/client');
  const Base = client.PrismaClient;
  client.PrismaClient = class extends Base { constructor(o) { super({ ...o, log: [{ emit: 'event', level: 'query' }] }); } };
  ({ prisma } = require('../../src/lib/prisma'));
  prisma.$on('query', (e) => { if (sql) sql.push({ query: e.query, params: e.params }); });

  const jwt = require('jsonwebtoken');
  const rand = rng(20261228);
  for (const [label, size] of [['A', { workers: 7, records: 60, tickets: 9 }], ['B', { workers: 5, records: 35, tickets: 4 }]]) {
    const tag = crypto.randomUUID().slice(0, 8);
    const { orgId, adminId } = await seedOrg(prisma, rand, `counts${label}-${tag}`, size);
    const sups = await prisma.user.findMany({ where: { orgId, role: 'SUPERVISOR' }, select: { id: true } });
    const locs = await prisma.location.findMany({ where: { orgId }, select: { id: true } });
    // Tickets assigned to supervisors, so ticketsAssigned differs per supervisor.
    for (let i = 0; i < sups.length * 2; i++) {
      await prisma.ticket.create({ data: { orgId, locationId: locs[i % locs.length].id, title: `Assigned ${i}`, assignedToId: sups[i % sups.length].id } });
    }
    // A child room, so the tree answer has children.
    await prisma.location.create({ data: { orgId, name: 'Annex', type: 'ROOM', parentId: locs[0].id, qrCode: `CNT${label}${tag.toUpperCase()}` } });
    H[label] = { orgId, supId: sups[0].id, token: jwt.sign({ userId: adminId, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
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

// The old answers, made exactly as the routes made them before (Prisma _count).
const workerSelect = {
  id: true, employeeId: true, name: true, phone: true, email: true,
  department: true, designation: true, gender: true, dateOfJoin: true,
  isActive: true, defaultShift: true, createdAt: true,
  _count: { select: { cleaningRecords: true } },
  workShiftId: true, workShift: { select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true } }
};
const supSelect = {
  id: true, name: true, email: true, phone: true, designation: true,
  employeeId: true, department: true, gender: true,
  isActive: true, createdAt: true,
  _count: { select: { cleaningRecords: true, ticketsAssigned: true } }
};
const json = (v) => JSON.stringify(v);

for (const label of ['A', 'B']) {
  test(`hospital ${label}: worker list answer is byte-identical to the old _count answer, every page and sort`, { skip }, async () => {
    const h = H[label];
    const where = { orgId: h.orgId, type: 'WORKER' };
    for (const [query, orderBy, skipN, take] of [
      ['limit=500', { name: 'asc' }, 0, 500],
      ['limit=3&page=2', { name: 'asc' }, 3, 3],
      ['limit=25&sort=newest&active=true', { createdAt: 'desc' }, 0, 25],
      ['limit=25&sort=cleanings', { cleaningRecords: { _count: 'desc' } }, 0, 25]
    ]) {
      const w = query.includes('active=true') ? { ...where, isActive: true } : where;
      const old = await prisma.worker.findMany({ where: w, orderBy: [orderBy, { id: 'asc' }], select: workerSelect, skip: skipN, take });
      const res = await get(`/api/workers?${query}`, h);
      assert.equal(res.statusCode, 200);
      const body = res.json();
      // sort=cleanings has no tie-break (old code too): workers with equal counts come in any order.
      const byId = (list) => (query.includes('cleanings') ? [...list].sort((a, b) => a.id.localeCompare(b.id)) : list);
      assert.equal(json(byId(body.workers)), json(byId(old)), `/workers?${query}`);
      assert.ok(body.workers.some((x) => x._count.cleaningRecords > 0));
      // Each count is this hospital's own: the records linked to that worker.
      for (const x of body.workers) {
        assert.equal(x._count.cleaningRecords, await prisma.cleaningRecord.count({ where: { orgId: h.orgId, workers: { some: { id: x.id } } } }));
      }
    }
  });

  test(`hospital ${label}: supervisor list and one supervisor are byte-identical to the old _count answers`, { skip }, async () => {
    const h = H[label];
    const old = await prisma.user.findMany({ where: { orgId: h.orgId, role: 'SUPERVISOR' }, orderBy: { name: 'asc' }, select: supSelect, take: 25 });
    const res = await get('/api/supervisors', h);
    assert.equal(res.statusCode, 200);
    assert.equal(json(res.json().supervisors), json(old));
    assert.ok(old.every((s) => s._count.cleaningRecords > 0 && s._count.ticketsAssigned > 0));

    const oldOne = await prisma.user.findFirst({
      where: { id: h.supId, orgId: h.orgId, role: 'SUPERVISOR' },
      select: {
        id: true, name: true, email: true, phone: true, designation: true,
        employeeId: true, department: true, gender: true, bloodGroup: true,
        dateOfBirth: true, dateOfJoin: true, address: true, aadharNo: true, notes: true,
        isActive: true, createdAt: true, updatedAt: true,
        _count: { select: { cleaningRecords: true, ticketsAssigned: true } }
      }
    });
    const one = await get(`/api/supervisors/${h.supId}`, h);
    assert.equal(one.statusCode, 200);
    assert.equal(one.body, json(oldOne));
  });

  test(`hospital ${label}: location list (flat and tree) is byte-identical to the old _count answer`, { skip }, async () => {
    const h = H[label];
    for (const tree of [false, true]) {
      let old = await prisma.location.findMany({
        where: { orgId: h.orgId },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        include: {
          children: tree ? { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], include: { children: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] } } } : false,
          cleaningSchedules: true,
          _count: { select: { cleaningRecords: true, tickets: true } }
        }
      });
      if (tree) old = old.filter((l) => l.parentId === null);
      const res = await get(`/api/locations${tree ? '?tree=true' : ''}`, h);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, json(old), `tree=${tree}`);
      assert.ok(old.some((l) => l._count.cleaningRecords > 0 && l._count.tickets > 0));
    }
  });
}

test('the counts read only the listed rows, never the whole table (no GROUP BY over every hospital)', { skip }, async () => {
  const h = H.A;
  for (const url of ['/api/workers?limit=500', '/api/supervisors', `/api/supervisors/${h.supId}`, '/api/locations', '/api/locations?tree=true']) {
    let body;
    const seen = await recordSql(async () => { body = (await get(url, h)).json(); });
    // Prisma's _count runs as "... FROM <table> WHERE 1=1 GROUP BY ...": every hospital's rows.
    const whole = seen.filter((s) => /WHERE 1=1 GROUP BY/.test(s.query));
    assert.deepEqual(whole.map((s) => s.query.slice(0, 120)), [], `${url} counts a whole table`);
    // And the count query carries the listed rows' ids.
    const rows = Array.isArray(body) ? body : (body.workers || body.supervisors || [body]);
    const counted = seen.filter((s) => /COUNT\(/i.test(s.query) && /"(_CleaningRecordToWorker|CleaningRecord|Ticket)"/.test(s.query));
    assert.ok(counted.length > 0, `${url}: no count query seen`);
    // One count names every listed row. Not "every count": the database reports a finished query a
    // moment late, so the previous request's count can land in this recording (failed once in CI on #257).
    const missing = rows.filter((r) => !counted.some((s) => s.params.includes(r.id)));
    assert.deepEqual(missing.map((r) => r.id), [], `${url}: no count query names these rows`);
  }
});

test('a new hospital with no staff or rooms still gets its empty lists', { skip }, async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Empty Org', slug: `counts-empty-${tag}` } });
  const admin = await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `counts-empty-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const h = { token: require('jsonwebtoken').sign({ userId: admin.id, orgId: org.id, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  for (const [url, pick] of [['/api/workers?limit=500', (b) => b.workers], ['/api/supervisors', (b) => b.supervisors], ['/api/locations', (b) => b], ['/api/locations?tree=true', (b) => b]]) {
    const res = await get(url, h);
    assert.equal(res.statusCode, 200, url);
    assert.deepEqual(pick(res.json()), [], url);
  }
});

'use strict';

// Load check (50 hospitals): GET /cleaning-records was the slowest statement (7.85 s each).
// Prisma's _count runs as a GROUP BY over the whole table, every hospital's rows, on every
// call. Same for the supervisor's "My Day" list and the super admin's worker list.
// The answers must stay byte-identical to the old _count answers, and each hospital's
// counts must be its own.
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

let prisma, app, owner;
const H = {};
let sql = null; // SQL statements seen while recording
const get = (url, token) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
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
  const sign = (userId, orgId, role) => jwt.sign({ userId, orgId, role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const rand = rng(20261229);
  for (const [label, size] of [['A', { workers: 7, records: 60, tickets: 3 }], ['B', { workers: 5, records: 35, tickets: 2 }]]) {
    const tag = crypto.randomUUID().slice(0, 8);
    const { orgId, adminId } = await seedOrg(prisma, rand, `ccount${label}-${tag}`, size);
    const sups = await prisma.user.findMany({ where: { orgId, role: 'SUPERVISOR' }, orderBy: { name: 'asc' }, select: { id: true } });
    const workers = await prisma.worker.findMany({ where: { orgId }, orderBy: { name: 'asc' }, select: { id: true } });
    const locs = await prisma.location.findMany({ where: { orgId }, orderBy: { name: 'asc' }, select: { id: true } });
    // Two recent records, so the default 30-day list (no from/to) is not empty; one of them late.
    for (const [i, late] of [[1, false], [2, true]]) {
      await prisma.cleaningRecord.create({
        data: {
          orgId, locationId: locs[i].id, supervisorId: sups[0].id, isLate: late, cleanedAt: new Date(Date.now() - i * 86400000),
          workers: { connect: workers.slice(0, i + 1).map((w) => ({ id: w.id })) },
          images: { create: Array.from({ length: i }, (_, k) => ({ imageUrl: `/images/uploads/${orgId}/recent-${i}-${k}.webp` })) }
        }
      });
    }
    H[label] = {
      orgId, supId: sups[0].id, workerId: workers[1].id, locationId: locs[2].id,
      admin: sign(adminId, orgId, 'ADMIN'), sup: sign(sups[0].id, orgId, 'SUPERVISOR')
    };
  }
  const su = await prisma.user.create({ data: { name: 'Owner', email: `ccount-owner-${crypto.randomUUID().slice(0, 8)}@example.invalid`, passwordHash: 'x', role: 'SUPER_ADMIN' } });
  owner = sign(su.id, null, 'SUPER_ADMIN');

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

const json = (v) => JSON.stringify(v);

// The old GET /cleaning-records answer, made exactly as the route made it before (Prisma _count).
async function oldCleaningList(q, user) {
  const { locationId, workerId, supervisorId, shift, from, to, status, page, limit, search, isLate, sort } = q;
  const where = { orgId: user.orgId };
  if (locationId) where.locationId = locationId;
  if (shift) where.shift = shift;
  if (status) where.status = status;
  if (workerId) where.workers = { some: { id: workerId } };
  if (isLate === 'true') where.isLate = true;
  if (isLate === 'false') where.isLate = false;
  if (search && search.trim()) where.location = { name: { contains: search.trim(), mode: 'insensitive' } };
  if (user.role === 'SUPERVISOR') where.supervisorId = user.id;
  else if (supervisorId) where.supervisorId = supervisorId;
  if (from || to) {
    where.cleanedAt = {};
    if (from) where.cleanedAt.gte = new Date(from.length === 10 ? from + 'T00:00:00+05:30' : from);
    if (to) where.cleanedAt.lte = new Date(to.length === 10 ? to + 'T23:59:59.999+05:30' : to);
  } else {
    const thirty = new Date();
    thirty.setDate(thirty.getDate() - 30);
    where.cleanedAt = { gte: thirty };
  }
  const take = Math.min(parseInt(limit) || 50, 100);
  const skip = ((parseInt(page) || 1) - 1) * take;
  let orderBy = { cleanedAt: 'desc' };
  if (sort === 'oldest') orderBy = { cleanedAt: 'asc' };
  if (sort === 'location') orderBy = [{ location: { name: 'asc' } }, { cleanedAt: 'desc' }];
  const [records, total, flaggedCount, lateCount] = await Promise.all([
    prisma.cleaningRecord.findMany({
      where, orderBy, take, skip,
      include: {
        location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } },
        supervisor: { select: { id: true, name: true } },
        workers: { select: { id: true, name: true } },
        images: { select: { id: true, imageUrl: true } },
        _count: { select: { images: true } }
      }
    }),
    prisma.cleaningRecord.count({ where }),
    prisma.cleaningRecord.count({ where: { ...where, status: 'FLAGGED' } }),
    prisma.cleaningRecord.count({ where: { ...where, isLate: true } })
  ]);
  const pages = Math.ceil(total / take);
  return { records, total, page: Math.floor(skip / take) + 1, pages, totalPages: pages, flaggedCount, lateCount };
}

// The old /my-day cleaning list (Prisma _count), for the given window.
function oldMyDay(orgId, userId, dayStart, dayEnd) {
  return prisma.cleaningRecord.findMany({
    where: { orgId, supervisorId: userId, cleanedAt: { gte: dayStart, lte: dayEnd } },
    orderBy: { cleanedAt: 'desc' },
    select: {
      id: true, shift: true, cleanedAt: true, isLate: true, status: true, notes: true,
      expectedShift: true, lateReason: true, flagReason: true,
      location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } },
      images: { select: { id: true, imageUrl: true } },
      workers: { select: { id: true, name: true } },
      _count: { select: { workers: true, images: true } }
    }
  });
}

const qs = (q) => new URLSearchParams(q).toString();

for (const label of ['A', 'B']) {
  test(`hospital ${label}: cleaning record list is byte-identical to the old _count answer (pages, filters, dates)`, { skip }, async () => {
    const h = H[label];
    const range = { from: '2026-09-01', to: '2026-10-19' };
    const cases = [
      [{}, 'ADMIN'], // default: last 30 days
      [{ ...range, limit: '100' }, 'ADMIN'],
      [{ ...range, limit: '7', page: '3' }, 'ADMIN'],
      [{ ...range, limit: '7', page: '99' }, 'ADMIN'], // past the last page
      [{ from: '2026-09-10', to: '2026-09-30', sort: 'oldest' }, 'ADMIN'],
      [{ ...range, sort: 'location', limit: '20' }, 'ADMIN'],
      [{ from: '2026-09-05T10:00:00.000Z', to: '2026-10-01T00:00:00.000Z' }, 'ADMIN'],
      [{ from: '2026-10-01' }, 'ADMIN'],
      [{ to: '2026-09-15' }, 'ADMIN'],
      [{ ...range, status: 'FLAGGED' }, 'ADMIN'],
      [{ ...range, isLate: 'false', limit: '100' }, 'ADMIN'],
      [{ isLate: 'true' }, 'ADMIN'],
      [{ ...range, workerId: h.workerId }, 'ADMIN'],
      [{ ...range, locationId: h.locationId }, 'ADMIN'],
      [{ ...range, supervisorId: h.supId }, 'ADMIN'],
      [{ ...range, search: 'room 3' }, 'ADMIN'],
      [{ ...range, limit: '100' }, 'SUPERVISOR'], // a supervisor sees only their own records
      [{}, 'SUPERVISOR']
    ];
    let withPhotos = 0;
    for (const [q, role] of cases) {
      const user = role === 'ADMIN' ? { orgId: h.orgId, role } : { orgId: h.orgId, role, id: h.supId };
      const old = await oldCleaningList(q, user);
      const res = await get(`/api/cleaning-records?${qs(q)}`, role === 'ADMIN' ? h.admin : h.sup);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.body, json(old), `${role} /cleaning-records?${qs(q)}`);
      withPhotos += old.records.filter((r) => r._count.images > 0).length;
    }
    assert.ok(withPhotos > 0, 'some listed records have photos');
  });

  test(`hospital ${label}: My Day list is byte-identical to the old _count answer`, { skip }, async () => {
    const h = H[label];
    const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10); // India date
    let photosAndCrew = false;
    for (const [date, days] of [['2026-10-19', 30], ['2026-10-19', 1], ['2026-09-20', 7], [today, 3]]) {
      const dayEnd = new Date(date + 'T23:59:59.999+05:30');
      const dayStart = new Date(date + 'T00:00:00+05:30');
      dayStart.setUTCDate(dayStart.getUTCDate() - (days - 1));
      for (const token of [h.sup, h.admin]) {
        const res = await get(`/api/my-day?date=${date}&days=${days}`, token);
        assert.equal(res.statusCode, 200, res.body);
        const userId = token === h.sup ? h.supId : undefined;
        const old = userId ? await oldMyDay(h.orgId, userId, dayStart, dayEnd) : null;
        // Owner review 29 Dec 2026: each record now also says the day or night it belongs to
        // (roundDate, nightRound; my-work-night-label.int.test.js). Everything else is as before.
        const asBefore = res.json().cleaning.records.map((r) => { const rest = { ...r }; delete rest.roundDate; delete rest.nightRound; return rest; });
        if (old) assert.equal(json(asBefore), json(old), `/my-day?date=${date}&days=${days}`);
        if (old && old.some((r) => r._count.images > 0) && old.some((r) => r._count.workers > 1)) photosAndCrew = true;
        if (!old) assert.equal(res.json().cleaning.count, 0); // the admin submitted none
      }
    }
    assert.ok(photosAndCrew, 'some listed records have photos and more than one worker');
  });

  test(`hospital ${label}: super admin worker list is byte-identical to the old _count answer, counts are this hospital's`, { skip }, async () => {
    const h = H[label];
    const old = await prisma.worker.findMany({
      where: { orgId: h.orgId },
      orderBy: { name: 'asc' },
      select: {
        id: true, employeeId: true, name: true, phone: true, email: true,
        department: true, designation: true, gender: true, dateOfJoin: true,
        isActive: true, createdAt: true,
        _count: { select: { cleaningRecords: true } }
      }
    });
    const res = await get(`/api/superadmin/organizations/${h.orgId}/workers`, owner);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.body, json(old));
    assert.ok(old.some((w) => w._count.cleaningRecords > 0));
    for (const w of res.json()) {
      assert.equal(w._count.cleaningRecords, await prisma.cleaningRecord.count({ where: { orgId: h.orgId, workers: { some: { id: w.id } } } }));
    }
  });
}

test('another hospital\'s worker, room or supervisor gives an empty list, never their records', { skip }, async () => {
  const range = 'from=2026-09-01&to=2026-10-19&limit=100';
  for (const filter of [`workerId=${H.A.workerId}`, `locationId=${H.A.locationId}`, `supervisorId=${H.A.supId}`]) {
    const res = await get(`/api/cleaning-records?${range}&${filter}`, H.B.admin);
    assert.equal(res.statusCode, 200);
    assert.deepEqual([res.json().records, res.json().total], [[], 0], filter);
  }
});

test('the counts never read the whole table (no GROUP BY over every hospital)', { skip }, async () => {
  const h = H.A;
  const wholeTable = [];
  for (const [url, token] of [
    ['/api/cleaning-records?from=2026-09-01&to=2026-10-19&limit=100', h.admin],
    ['/api/cleaning-records', h.sup],
    ['/api/my-day?date=2026-10-19&days=30', h.sup],
    [`/api/superadmin/organizations/${h.orgId}/workers`, owner]
  ]) {
    let body;
    const seen = await recordSql(async () => { body = (await get(url, token)).json(); });
    // Prisma's _count runs as "... FROM <table> WHERE 1=1 GROUP BY ...": every hospital's rows.
    const whole = seen.filter((s) => /WHERE 1=1 GROUP BY/.test(s.query));
    if (whole.length) wholeTable.push(url);
    if (Array.isArray(body) && !whole.length) {
      // The worker count names the listed workers.
      const counted = seen.filter((s) => /COUNT\(/i.test(s.query) && /_CleaningRecordToWorker/.test(s.query));
      assert.ok(counted.length > 0, `${url}: no count query seen`);
      for (const s of counted) for (const w of body) assert.ok(s.params.includes(w.id), `${url}: count query does not name ${w.id}`);
    }
  }
  assert.deepEqual(wholeTable, [], 'these count a whole table (SELECT ... WHERE 1=1 GROUP BY ...)');
});

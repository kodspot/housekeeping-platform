'use strict';

// M25 (NABH report): every cleaning record of the period (up to 400 days) was loaded with its
// room and the room's parent, although the report never reads them (the rooms are loaded once
// already). The records now carry only the columns the report reads.
// Proof that the answer is unchanged: the NABH preview of a seeded hospital, computed once with
// the old record columns (put back through a wrapper) and once with the new ones, is
// byte-identical.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

// The records query as it was before M25 (src/routes/nabh.js, since 5ab27ae).
const OLD_SELECT = {
  id: true, locationId: true, shift: true, cleanedAt: true, status: true, isLate: true,
  location: { select: { type: true, parent: { select: { name: true } } } },
  _count: { select: { images: true } }
};

let prisma, app, token;
let useOldSelect = false;
const selects = []; // the record columns the report asked for
let seededRecords = 0;
const at = (day, hh) => new Date(`2026-09-${String(day).padStart(2, '0')}T${String(hh).padStart(2, '0')}:15:00+05:30`);

async function seedHospital(name, rooms) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name, slug: `nabh-${tag}`, nabhEnabled: true, weeklyOffDays: [0] } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', role: 'ADMIN', email: `admin-${tag}@example.invalid`, passwordHash: 'x' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  for (const [shift, s, e] of [['MORNING', 6, 12], ['AFTERNOON', 12, 17], ['EVENING', 17, 21]]) {
    await prisma.shiftConfig.create({ data: { orgId, shift, startHour: s, endHour: e } });
  }
  const block = await prisma.location.create({ data: { orgId, name: 'Block A', type: 'BUILDING', qrCode: `NABH-${tag}-B` } });
  const floors = {};
  for (const f of ['Floor 1', 'Floor 2']) {
    floors[f] = await prisma.location.create({ data: { orgId, name: f, type: 'FLOOR', parentId: block.id, qrCode: `NABH-${tag}-${f.replace(' ', '')}` } });
  }
  let n = 0;
  let records = 0;
  for (const [i, r] of rooms.entries()) {
    const loc = await prisma.location.create({ data: { orgId, name: r.name, type: r.type, parentId: r.floor ? floors[r.floor].id : null, qrCode: `NABH-${tag}-R${i}` } });
    await prisma.cleaningSchedule.create({ data: { orgId, locationId: loc.id, frequency: r.frequency, shifts: r.shifts } });
    for (let day = 1; day <= 21; day++) {
      for (const shift of r.shifts) {
        n++;
        if (n % 5 === 0) continue; // missed round
        const hour = { MORNING: 8, AFTERNOON: 13, EVENING: 18 }[shift];
        await prisma.cleaningRecord.create({
          data: {
            orgId, locationId: loc.id, supervisorId: sup.id, shift, cleanedAt: at(day, hour + (n % 7 === 0 ? 5 : 0)),
            isLate: n % 7 === 0, status: n % 11 === 0 ? 'FLAGGED' : 'SUBMITTED',
            images: n % 3 === 0 ? undefined : { create: [{ imageUrl: `/images/uploads/${orgId}/nabh-${n}.webp` }] }
          }
        });
        records++;
      }
    }
    if (i % 2 === 0) {
      await prisma.ticket.create({ data: { orgId, locationId: loc.id, title: 'Complaint', status: 'RESOLVED', createdAt: at(4 + i, 9), resolvedAt: at(4 + i, 14) } });
      await prisma.ticket.create({ data: { orgId, locationId: loc.id, title: 'Complaint', status: 'OPEN', createdAt: at(10 + i, 9) } });
    }
  }
  const worker = await prisma.worker.create({ data: { orgId, name: 'Asha' } });
  for (let day = 1; day <= 21; day += 2) {
    await prisma.attendance.create({ data: { orgId, workerId: worker.id, markedById: sup.id, date: new Date(`2026-09-${String(day).padStart(2, '0')}T00:00:00Z`), shift: 'GENERAL', status: day % 3 ? 'PRESENT' : 'HALF_DAY' } });
  }
  return { orgId, admin, records };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const { orgId, admin, records } = await seedHospital('NABH Hospital', [
    { name: 'Room 101', type: 'ROOM', floor: 'Floor 1', frequency: 'ONCE_DAILY', shifts: ['MORNING'] },
    { name: 'Washroom 1', type: 'WASHROOM', floor: 'Floor 1', frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] },
    { name: 'Room 201', type: 'ROOM', floor: 'Floor 2', frequency: 'WEEKLY', shifts: ['MORNING'] },
    { name: 'Corridor 2', type: 'CORRIDOR', floor: 'Floor 2', frequency: 'ONCE_DAILY', shifts: ['AFTERNOON'] },
    { name: 'Lobby', type: 'ROOM', floor: null, frequency: 'ONCE_DAILY', shifts: ['MORNING'] }
  ]);
  // Another hospital in the same month: none of its records may count.
  await seedHospital('Other Hospital', [{ name: 'Room 101', type: 'ROOM', floor: 'Floor 1', frequency: 'ONCE_DAILY', shifts: ['MORNING'] }]);
  seededRecords = records;
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const realFindMany = prisma.cleaningRecord.findMany;
  prisma.cleaningRecord.findMany = function (args) {
    if (args && args.select && args.select._count) { // the NABH report's records query
      selects.push(args.select);
      if (useOldSelect) args = { ...args, select: OLD_SELECT };
    }
    return realFindMany.call(this, args);
  };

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

const preview = () => app.inject({ method: 'GET', url: '/api/nabh/preview?from=2026-09-01&to=2026-09-21', headers: { authorization: `Bearer ${token}` } });

test('the NABH report gives the same answer with the lighter records', { skip }, async () => {
  useOldSelect = true;
  const old = await preview();
  useOldSelect = false;
  selects.length = 0;
  const now = await preview();
  assert.equal(old.statusCode, 200, old.body.slice(0, 200));
  assert.equal(now.statusCode, 200, now.body.slice(0, 200));
  assert.equal(now.body, old.body); // byte-identical
  assert.equal(now.json().summary.totalRecords, seededRecords); // only this hospital's records
});

test('the NABH report loads only the record columns it reads, not each record\'s room', { skip }, async () => {
  selects.length = 0;
  assert.equal((await preview()).statusCode, 200);
  assert.equal(selects.length, 1);
  assert.deepEqual(Object.keys(selects[0]).sort(), ['_count', 'cleanedAt', 'extraReason', 'isLate', 'locationId', 'shift', 'status']); // extraReason: an extra cleaning is not the round's cleaning (owner 2026-12-30)
});

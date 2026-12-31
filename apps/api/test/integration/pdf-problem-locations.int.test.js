'use strict';

// Bug R9: the organisation PDF's "7. Problem Locations" was always empty.
// Scenario: in September a washroom has two cleanings the admin flagged and one complaint,
// another room has three complaints. The admin downloads the organisation report for
// September and expects both rooms listed as problem locations (flagged x 2 + tickets).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, gatherReportData, orgId;
const FROM = new Date('2026-09-01T00:00:00+05:30');
const TO = new Date('2026-09-30T23:59:59.999+05:30');
const at = (s) => new Date(s + '+05:30');

async function seedHospital(name) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name, slug: `problem-${tag}` } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: 'Sup', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const floor = await prisma.location.create({ data: { orgId: org.id, name: 'Floor 1', type: 'FLOOR', qrCode: `PROB-${tag}-F` } });
  const room = (n, type) => prisma.location.create({ data: { orgId: org.id, name: n, type, parentId: floor.id, qrCode: `PROB-${tag}-${n.replace(/\W/g, '')}` } });
  const clean = (loc, status, when) => prisma.cleaningRecord.create({ data: { orgId: org.id, locationId: loc.id, supervisorId: sup.id, status, cleanedAt: at(when) } });
  const ticket = (loc, when) => prisma.ticket.create({ data: { orgId: org.id, locationId: loc.id, title: 'Complaint', createdAt: at(when) } });
  return { org, room, clean, ticket };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ({ gatherReportData } = require('../../src/routes/reports'));

  const h = await seedHospital('Problem Rooms Hospital');
  orgId = h.org.id;
  const washroom = await h.room('Washroom 1', 'WASHROOM');
  const ward = await h.room('Ward 2', 'ROOM');
  const quiet = await h.room('Room 3', 'ROOM');
  await h.clean(washroom, 'FLAGGED', '2026-09-03T08:00:00');
  await h.clean(washroom, 'FLAGGED', '2026-09-04T08:00:00');
  await h.clean(washroom, 'SUBMITTED', '2026-09-05T08:00:00');
  await h.ticket(washroom, '2026-09-06T10:00:00');
  await h.ticket(ward, '2026-09-07T10:00:00');
  await h.ticket(ward, '2026-09-08T10:00:00');
  await h.ticket(ward, '2026-09-30T23:00:00');
  await h.ticket(ward, '2026-10-01T00:10:00'); // after the period
  await h.clean(washroom, 'FLAGGED', '2026-08-31T23:50:00'); // before the period
  await h.clean(quiet, 'SUBMITTED', '2026-09-09T08:00:00'); // nothing wrong: not listed

  // Another hospital with complaints and flags in the same month: never counted here.
  const other = await seedHospital('Other Hospital');
  const otherRoom = await other.room('Washroom 1', 'WASHROOM');
  await other.clean(otherRoom, 'FLAGGED', '2026-09-03T08:00:00');
  for (let i = 0; i < 4; i++) await other.ticket(otherRoom, '2026-09-10T10:00:00');
});

after(async () => {
  if (prisma) await prisma.$disconnect();
});

test('the organisation report lists rooms with flagged cleanings or complaints in the period', { skip }, async () => {
  const data = await gatherReportData(orgId, FROM, TO);
  assert.deepEqual(data.problemLocations, [
    { name: 'Floor 1 > Washroom 1', type: 'WASHROOM', flagged: 2, tickets: 1, score: 5 },
    { name: 'Floor 1 > Ward 2', type: 'ROOM', flagged: 0, tickets: 3, score: 3 }
  ]);
});

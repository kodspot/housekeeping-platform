'use strict';

// Bug C3: the cleaning CSV export silently stopped at 5,000 rows (the newest), with no date
// limit, so a hospital exporting a longer period got a file that looked complete but was not.
// It is now read in batches and streamed, so it is complete and memory stays bounded.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, token, orgId, room;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  orgId = (await prisma.organization.create({ data: { name: 'CSV Hospital', slug: `csv-${tag}` } })).id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `csv-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup', email: `csv-sup-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  room = await prisma.location.create({ data: { orgId, name: 'Ward 1', type: 'ROOM', qrCode: `CSV${tag.toUpperCase()}` } });
  const start = Date.parse('2026-01-01T03:00:00Z');
  await prisma.cleaningRecord.createMany({
    data: Array.from({ length: 5200 }, (_, i) => ({ orgId, locationId: room.id, supervisorId: sup.id, shift: 'GENERAL', cleanedAt: new Date(start + i * 3600 * 1000) }))
  });
  // Another hospital's records never appear.
  const other = (await prisma.organization.create({ data: { name: 'Other', slug: `csv-other-${tag}` } })).id;
  const otherSup = await prisma.user.create({ data: { orgId: other, name: 'Other Sup', email: `csv-o-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
  const otherRoom = await prisma.location.create({ data: { orgId: other, name: 'Other Ward', type: 'ROOM', qrCode: `CSVO${tag.toUpperCase()}` } });
  await prisma.cleaningRecord.createMany({ data: [{ orgId: other, locationId: otherRoom.id, supervisorId: otherSup.id, shift: 'GENERAL', cleanedAt: new Date(start) }] });
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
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

test('the CSV holds every record of the hospital, newest first, header once', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/cleaning-records/export', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/csv/);
  const lines = res.body.split('\n');
  assert.equal(lines[0], 'Date,Time,Location,Type,Shift,Supervisor,Workers,Status,Late,Late Reason,Notes,Extra Cleaning'); // the last column was added with extra cleaning (owner 2026-12-30)
  assert.equal(lines.length, 1 + 5200, 'every record');
  assert.ok(!res.body.endsWith('\n'), 'no trailing newline, as before');
  assert.ok(!res.body.includes('Other Ward'), 'never another hospital');
  assert.match(lines[1], /^\d+\/\d+\/2026,/);
  assert.ok(lines.slice(1).every((l) => l.includes(',Ward 1,ROOM,GENERAL,Sup,')), 'every row is this hospital\'s room');
});

'use strict';

// Bug C9: a room without a cleaning schedule made every phone log a failed request. The cleaning
// screen asks for the room's schedule; the server answered 404 "No schedule found", which the
// page reads as "no schedule" (it works), but the browser logs each 404 as an error.
// Now the screen asks with ?optional=1 and gets 200 null for "no schedule". Without the flag the
// answer is unchanged (404), so phones still running the old screen keep working.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, sup, otherSup, rooms;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const jwt = require('jsonwebtoken');
  const tag = crypto.randomUUID().slice(0, 8).toUpperCase();
  const hospital = async (name) => {
    const org = await prisma.organization.create({ data: { name, slug: `c9-${name.split(' ')[0].toLowerCase()}-${tag.toLowerCase()}` } });
    const user = await prisma.user.create({ data: { orgId: org.id, name: 'Sup', role: 'SUPERVISOR', email: `c9-${org.slug}@example.invalid`, passwordHash: 'x' } });
    const token = jwt.sign({ userId: user.id, orgId: org.id, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const room = (n) => prisma.location.create({ data: { orgId: org.id, name: n, type: 'ROOM', qrCode: `C9${tag}${org.slug.slice(3, 6)}${n.replace(/\W/g, '')}`.toUpperCase() } });
    return { org, token, room };
  };
  const a = await hospital('City Hospital');
  const b = await hospital('Other Hospital');
  sup = a.token;
  otherSup = b.token;
  rooms = { scheduled: await a.room('Ward 101'), none: await a.room('Ward 102') };
  await prisma.cleaningSchedule.create({ data: { orgId: a.org.id, locationId: rooms.scheduled.id, frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] } });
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

const get = (room, query, token = sup) => app.inject({ method: 'GET', url: `/api/locations/${room.id}/schedule${query}`, headers: { authorization: `Bearer ${token}` } });

test('C9: a room without a schedule, asked with ?optional=1: 200 and null', { skip }, async () => {
  const res = await get(rooms.none, '?optional=1');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.body, 'null');
  assert.match(res.headers['content-type'], /application\/json/, 'a JSON answer the phone can keep for offline use');
});

test('C9: a room with a schedule, with or without the flag: the same schedule as before', { skip }, async () => {
  const plain = await get(rooms.scheduled, '');
  const flagged = await get(rooms.scheduled, '?optional=1');
  assert.equal(plain.statusCode, 200);
  assert.equal(flagged.statusCode, 200);
  assert.deepEqual(flagged.json(), plain.json());
  assert.deepEqual(plain.json().shifts, ['MORNING', 'EVENING']);
  assert.equal(plain.json().location.name, 'Ward 101');
});

test('C9: without the flag (older screens) a room without a schedule still answers 404', { skip }, async () => {
  const res = await get(rooms.none, '');
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().error, 'No schedule found for this location');
});

test('another hospital gets none of this room\'s schedule, with or without the flag', { skip }, async () => {
  const flagged = await get(rooms.scheduled, '?optional=1', otherSup);
  assert.equal(flagged.statusCode, 200);
  assert.equal(flagged.body, 'null', 'the same answer as a room with no schedule: nothing of hospital A');
  const plain = await get(rooms.scheduled, '', otherSup);
  assert.equal(plain.statusCode, 404);
  assert.ok(!plain.body.includes(rooms.scheduled.id) && !plain.body.includes('Ward 101'));
});

'use strict';

// Load check L5, the same for "Room empty": the mark's photo is in the bucket before its
// transaction asks for a database connection, and Prisma's default wait for one is 2 s. At a
// busy moment that answered 500 and the phone outbox sent the mark and its photo again.
//
// The app gets a pool of one connection; another transaction holds it for 3 s from the moment
// the photo is stored, i.e. just before the mark's own transaction starts.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, stopApp, seedHospital, call } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const HOLD_MS = 3000;

let prisma, A, holding = null;

before(async () => {
  if (skip) return;
  const url = new URL(DB_URL);
  url.searchParams.set('connection_limit', '1');
  process.env.INTEGRATION_DATABASE_URL = url.toString();
  // The bucket is stubbed: storing the photo hands the only connection to another transaction.
  const r2 = require('../../src/lib/r2');
  r2.uploadToR2 = async (buffer, mimetype, orgId) => {
    await new Promise((entered) => {
      holding = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        entered();
        await new Promise((r) => setTimeout(r, HOLD_MS));
      }, { timeout: HOLD_MS + 5000 });
    });
    return `/images/uploads/${orgId}/vacant-busy.jpg`;
  };
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
});
after(async () => {
  if (skip) return;
  await holding;
  await stopApp();
});

test('every connection busy for 3 s when a room is marked empty: it waits and is saved once', { skip }, async () => {
  const res = await call({ method: 'POST', path: '/api/room-vacancies', body: { multipart: { locationId: ':room' } } }, { pathRefs: A, bodyRefs: A, caller: A, role: 'SUPERVISOR' });
  assert.ok(holding, 'the connection was held while the mark was saved');
  assert.equal(res.statusCode, 201, res.body);
  await holding;
  assert.equal(await prisma.roomVacancy.count({ where: { orgId: A.orgId, locationId: A.ids.room, occupiedAt: null } }), 1);
});

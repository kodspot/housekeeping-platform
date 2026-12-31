'use strict';

// Bug V2: "Patient is here now" is judged at the moment it was pressed (now − agoMs), yet it
// ended every running vacancy of the room, also one marked empty after the tap. A tap that
// reached the server late (the phone was offline) ended the newer vacancy at zero length, so
// the empty room's rounds counted as missed. A vacancy that began more than 2 minutes after
// the tap (a phone clock a little off) is now left running.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, stopApp, seedHospital, call } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A;
const sup = (method, path, body) => call({ method, path, body }, { pathRefs: A, bodyRefs: A, caller: A, role: 'SUPERVISOR' });
const markEmpty = async () => {
  const res = await sup('POST', '/api/room-vacancies', { multipart: { locationId: ':room' } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().vacancy.id;
};
const tap = async (agoMs) => {
  const res = await sup('POST', '/api/room-vacancies/occupied', { locationId: ':room', ...(agoMs != null ? { agoMs } : {}) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().ended;
};
const row = (id) => prisma.roomVacancy.findUnique({ where: { id } });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
});
after(stopApp);

test('a "Patient is here now" that arrives late does not end a vacancy marked after it; a normal tap does', { skip }, async () => {
  const id = await markEmpty();
  assert.equal(await tap(2 * 3600000), 0, 'pressed 2 hours ago, before the room was marked empty');
  assert.equal((await row(id)).occupiedAt, null, 'still vacant');

  assert.equal(await tap(), 1);
  const v = await row(id);
  assert.ok(v.occupiedAt >= v.vacantAt, 'ended now');
});

test('a tap pressed up to 2 minutes before the mark (phone clock a little off) still ends it, never before it began', { skip }, async () => {
  const id = await markEmpty();
  assert.equal(await tap(60000), 1);
  const v = await row(id);
  assert.equal(v.occupiedAt.getTime(), v.vacantAt.getTime());
});

'use strict';

// Owner review 29 Dec 2026, issue 10 (BUGS.md Q7): on "My Work" a supervisor saw last night's
// records (3:09-4:16 AM) and this afternoon's in one list with the time only. GET /api/my-day now
// also says which working day or night each record belongs to (roundDate, nightRound), by the rule
// today's screens already use (a round over midnight is one night, bugs N3/N5). Which records a
// day lists is unchanged.
// Scenario: Demo Night Hospital's evening round runs 20:00-06:00.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let A, B, prisma;
const at = (india) => new Date(india + '+05:30');
const myDay = (hospital, date) => inject({ method: 'GET', url: `/api/my-day?date=${date}`, headers: { authorization: `Bearer ${hospital.tokens.SUPERVISOR}` } });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
  await prisma.shiftConfig.create({ data: { orgId: A.orgId, shift: 'EVENING', startHour: 20, startMin: 0, endHour: 6, endMin: 0 } });
  require('../../src/services/round-times').forgetRoundTimes(A.orgId);
  const rec = (shift, cleanedAt) => prisma.cleaningRecord.create({ data: { orgId: A.orgId, locationId: A.ids.room, supervisorId: A.ids.supUser, shift, cleanedAt } });
  await rec('EVENING', at('2026-11-28T23:10:00'));
  await rec('EVENING', at('2026-11-29T03:09:00'));
  await rec('EVENING', at('2026-11-29T04:16:00'));
  await rec('AFTERNOON', at('2026-11-29T15:07:00'));
  await rec('EVENING', at('2026-11-29T21:30:00'));
});
after(stopApp);

test('a day\'s list is unchanged, and each record says the day or night it belongs to', { skip }, async () => {
  const res = await myDay(A, '2026-11-29');
  assert.equal(res.statusCode, 200, res.body);
  const rows = res.json().cleaning.records.map((r) => [new Date(r.cleanedAt).toISOString(), r.shift, r.nightRound, r.roundDate]);
  assert.deepEqual(rows, [
    [at('2026-11-29T21:30:00').toISOString(), 'EVENING', true, '2026-11-29'], // tonight's round
    [at('2026-11-29T15:07:00').toISOString(), 'AFTERNOON', false, '2026-11-29'],
    [at('2026-11-29T04:16:00').toISOString(), 'EVENING', true, '2026-11-28'], // the night that began on the 28th
    [at('2026-11-29T03:09:00').toISOString(), 'EVENING', true, '2026-11-28']
  ]);
  assert.equal(res.json().cleaning.count, 4, 'the calendar day\'s records, as before');
  const dayBefore = (await myDay(A, '2026-11-28')).json().cleaning.records;
  assert.deepEqual(dayBefore.map((r) => [r.nightRound, r.roundDate]), [[true, '2026-11-28']]);
});

test('hospital wall: another hospital\'s supervisor sees none of it', { skip }, async () => {
  const res = await myDay(B, '2026-11-29');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().cleaning.count, 0);
  assert.ok(!res.body.includes(A.orgId) && !res.body.includes(A.ids.room));
});

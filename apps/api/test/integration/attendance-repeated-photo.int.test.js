'use strict';

// Owner review 29 Dec 2026, issue 9 (BUGS.md Q4): an attendance photo used again. The check
// compared a new photo only with other workers' photos, so the same worker's photo of an earlier
// day was never noticed. It is flagged now (flagged, not refused: the owner's decision).
// Scenario: a supervisor sends Monday's photo of a worker again on Tuesday.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const sharp = require('sharp');
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let A, B, prisma;
const picture = (colour) => sharp({ create: { width: 16, height: 16, channels: 3, background: colour } }).jpeg().toBuffer();
const day = (offset) => new Date(new Date(Date.now() + 5.5 * 3600000 + offset * 86400000).toISOString().slice(0, 10) + 'T00:00:00Z');
const upload = (hospital, attendanceId, bytes) => {
  const boundary = `----rp${crypto.randomUUID()}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return inject({ method: 'POST', url: `/api/attendance/${attendanceId}/photo`, payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: `Bearer ${hospital.tokens.SUPERVISOR}` } });
};
const flagsOf = async (id) => (await prisma.attendance.findUnique({ where: { id } })).fraudFlags;
const mark = (hospital, workerId, offset) => prisma.attendance.create({ data: { orgId: hospital.orgId, workerId, markedById: hospital.ids.supUser, date: day(offset), shift: 'GENERAL', status: 'ABSENT' } });

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
});
after(stopApp);

test('the same worker\'s photo of an earlier day sent again is flagged, with the day it was first used', { skip }, async () => {
  const monday = await mark(A, A.ids.worker, -2);
  const tuesday = await mark(A, A.ids.worker, -1);
  const photo = await picture('#336699');
  const first = await upload(A, monday.id, photo);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(await flagsOf(monday.id), [], 'a first use is not flagged');
  assert.equal(first.json().warning, undefined);

  const again = await upload(A, tuesday.id, photo);
  assert.equal(again.statusCode, 200, 'flagged, not refused: ' + again.body);
  const flags = await flagsOf(tuesday.id);
  assert.equal(flags.length, 1);
  assert.match(flags[0], /^DUPLICATE_PHOTO:.+ Worker:\d{4}-\d{2}-\d{2}$/);
  assert.ok(flags[0].endsWith(monday.date.toISOString().slice(0, 10)), flags[0]);
  assert.match(again.json().warning, /already used/);
});

test('sending a record\'s own photo again (a retry) is not flagged', { skip }, async () => {
  const rec = await mark(A, A.ids.otherWorker, -1);
  const photo = await picture('#993366');
  assert.equal((await upload(A, rec.id, photo)).statusCode, 200);
  assert.equal((await upload(A, rec.id, photo)).statusCode, 200);
  assert.deepEqual(await flagsOf(rec.id), []);
});

test('another worker\'s photo is flagged as before; a new photo is not', { skip }, async () => {
  const mine = await mark(A, A.ids.worker, -3);
  const theirs = await mark(A, A.ids.otherWorker, -3);
  const photo = await picture('#669933');
  await upload(A, mine.id, photo);
  const res = await upload(A, theirs.id, photo);
  assert.equal(res.statusCode, 200, res.body);
  assert.match((await flagsOf(theirs.id))[0], /^DUPLICATE_PHOTO:.+ Worker:/);
  assert.match(res.json().warning, /matches another worker/);
  const fresh = await mark(A, A.ids.otherWorker, -4);
  await upload(A, fresh.id, await picture('#112233'));
  assert.deepEqual(await flagsOf(fresh.id), []);
});

test('hospital wall: the same picture in another hospital is not compared', { skip }, async () => {
  const photo = await picture('#445566');
  const a = await mark(A, A.ids.worker, -5);
  const b = await mark(B, B.ids.worker, -4);
  await upload(A, a.id, photo);
  const res = await upload(B, b.id, photo);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(await flagsOf(b.id), []);
  assert.ok(!res.body.includes(A.marker), 'nothing of hospital A');
  assert.equal((await upload(B, a.id, photo)).statusCode, 404, 'another hospital\'s record is not found');
});

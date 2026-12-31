'use strict';

// Vacant rooms API (owner rules 2026-12-23): a supervisor marks a patient room empty with
// one photo and later "Patient is here now"; an admin lists, ends, rejects and un-rejects.
// The hospital switch only gates new marks. Another hospital is refused everywhere.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, stopApp, seedHospital, call } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A, B;
const as = (h, role, method, path, body) => call({ method, path, body }, { pathRefs: h, bodyRefs: h, caller: h, role });
const sup = (method, path, body) => as(A, 'SUPERVISOR', method, path, body);
const admin = (method, path, body) => as(A, 'ADMIN', method, path, body);
const mark = (fields) => sup('POST', '/api/room-vacancies', { multipart: { locationId: ':room', ...fields } });
const setSwitch = (h, value) => prisma.orgSetting.update({ where: { orgId_key: { orgId: h.orgId, key: 'cleaning.vacantRooms' } }, data: { value } });
// audit() is not awaited by the routes: wait for the row.
async function auditRow(action, entityId) {
  for (let i = 0; i < 40; i++) {
    const row = await prisma.auditLog.findFirst({ where: { orgId: A.orgId, action, entityId } });
    if (row) return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
  B = await seedHospital('B');
});
after(stopApp);

test('switch off (the default for hospitals from before): no button, a mark is refused', { skip }, async () => {
  await setSwitch(A, false);
  try {
    const room = (await sup('GET', '/api/room-vacancies/room?locationId=:room')).json();
    assert.deepEqual([room.enabled, room.canMark, room.vacancy], [false, false, null]);
    const res = await mark();
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, 'VACANT_OFF');
    assert.equal(require('../../src/services/settings').SETTINGS['cleaning.vacantRooms'].default, false);
  } finally { await setSwitch(A, true); }
});

test('a patient room is marked empty with one photo, once', { skip }, async () => {
  assert.equal((await sup('GET', '/api/room-vacancies/room?locationId=:room')).json().canMark, true);
  const res = await mark();
  assert.equal(res.statusCode, 201, res.body);
  const v = res.json().vacancy;
  assert.equal(v.locationId, A.ids.room);
  assert.equal(v.vacantById, A.ids.supUser);
  assert.match(v.photoUrl, new RegExp(`^/images/uploads/${A.orgId}/`));
  assert.equal(v.occupiedAt, null);

  const room = (await sup('GET', '/api/room-vacancies/room?locationId=:room')).json();
  assert.equal(room.canMark, false);
  assert.equal(room.vacancy.id, v.id);
  assert.match(room.vacancy.byName, /Sup$/);

  const again = await mark();
  assert.equal(again.statusCode, 409, again.body);
  assert.equal(again.json().code, 'ALREADY_VACANT');
  assert.ok(await auditRow('room_marked_vacant', v.id), 'audit row written');
});

test('"Patient is here now" ends it with one tap; nothing running is not an error', { skip }, async () => {
  const res = await sup('POST', '/api/room-vacancies/occupied', { locationId: ':room' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().ended, 1);
  const row = await prisma.roomVacancy.findFirst({ where: { orgId: A.orgId, locationId: A.ids.room } });
  assert.ok(row.occupiedAt >= row.vacantAt);
  assert.equal(row.occupiedById, A.ids.supUser);
  assert.ok(await auditRow('room_marked_occupied', row.id), 'audit row written');
  assert.equal((await sup('POST', '/api/room-vacancies/occupied', { locationId: ':room' })).json().ended, 0);
  assert.equal((await sup('GET', '/api/room-vacancies/room?locationId=:room')).json().canMark, true);
});

test('no photo, a place that is not a patient room, no daily schedule: refused', { skip }, async () => {
  const boundary = '----novacantphoto';
  const noPhoto = await require('./wall-helpers').inject({
    method: 'POST', url: '/api/room-vacancies',
    headers: { authorization: `Bearer ${A.tokens.SUPERVISOR}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="locationId"\r\n\r\n${A.ids.room}\r\n--${boundary}--\r\n`
  });
  assert.equal(noPhoto.statusCode, 400, noPhoto.body);
  assert.equal(noPhoto.json().code, 'PHOTO_REQUIRED');

  const floor = await mark({ locationId: ':floor' });
  assert.equal([floor.statusCode, floor.json().code].join(), '400,NOT_A_PATIENT_ROOM');
  const unscheduled = await mark({ locationId: ':emptyRoom' });
  assert.equal([unscheduled.statusCode, unscheduled.json().code].join(), '400,NO_DAILY_SCHEDULE');
  await prisma.cleaningSchedule.updateMany({ where: { orgId: A.orgId, locationId: A.ids.room }, data: { frequency: 'WEEKLY' } });
  try {
    const weekly = await mark();
    assert.equal([weekly.statusCode, weekly.json().code].join(), '400,NO_DAILY_SCHEDULE');
    assert.equal((await sup('GET', '/api/room-vacancies/room?locationId=:room')).json().canMark, false);
  } finally {
    await prisma.cleaningSchedule.updateMany({ where: { orgId: A.orgId, locationId: A.ids.room }, data: { frequency: 'ONCE_DAILY' } });
  }
  assert.equal(await prisma.roomVacancy.count({ where: { orgId: A.orgId, locationId: A.ids.room, occupiedAt: null } }), 0);
});

test('a mark that waited on the phone keeps its press time and is saved once', { skip }, async () => {
  const clientRef = 'vac-' + crypto.randomUUID().slice(0, 12);
  const a = await mark({ clientRef, agoMs: String(3600000) });
  const b = await mark({ clientRef, agoMs: String(3700000) });
  assert.equal(a.statusCode, 201, a.body);
  assert.equal(b.statusCode, 200, b.body);
  assert.equal(b.json().vacancy.id, a.json().vacancy.id);
  const waited = Date.now() - new Date(a.json().vacancy.vacantAt).getTime();
  assert.ok(waited > 3590000 && waited < 3660000, `pressed about an hour ago, got ${waited} ms`);
  // "Patient is here now", pressed half an hour ago.
  await sup('POST', '/api/room-vacancies/occupied', { locationId: ':room', agoMs: 1800000 });
  const row = await prisma.roomVacancy.findUnique({ where: { id: a.json().vacancy.id } });
  const ran = row.occupiedAt - row.vacantAt;
  assert.ok(ran > 1790000 && ran < 1860000, `vacant for about half an hour, got ${ran} ms`);
});

test('the same floor check-in rule as cleaning', { skip }, async () => {
  const held = await prisma.floorCheckIn.findMany({ where: { orgId: A.orgId } });
  await prisma.floorCheckIn.deleteMany({ where: { orgId: A.orgId } });
  try {
    const res = await mark();
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, 'CHECK_IN_REQUIRED');
  } finally { await prisma.floorCheckIn.createMany({ data: held }); }
});

test('admin: list with "cleaned since vacated", end, reject and undo, each with its record', { skip }, async () => {
  const v = (await mark()).json().vacancy;
  let list = (await admin('GET', '/api/room-vacancies')).json().vacancies;
  let mine = list.find((x) => x.id === v.id);
  assert.ok(mine, 'the running vacancy is listed');
  assert.deepEqual([mine.status, mine.cleanedSince], ['VACANT', null]);
  assert.match(mine.roomName, /Block → .* Floor → .* Room$/);
  assert.ok(list.every((x) => x.status === 'VACANT'), 'only rooms vacant now');
  assert.ok(new Date(list[0].vacantAt) <= new Date(list[list.length - 1].vacantAt), 'longest vacant first');

  // A cleaning recorded after the room was marked empty (the discharge cleaning).
  await prisma.cleaningRecord.create({ data: { orgId: A.orgId, locationId: A.ids.room, supervisorId: A.ids.supUser } });
  mine = (await admin('GET', '/api/room-vacancies?locationId=:room')).json().vacancies.find((x) => x.id === v.id);
  assert.ok(mine.cleanedSince, 'cleaned since vacated');

  assert.equal((await admin('POST', `/api/room-vacancies/${v.id}/end`, { reason: ' ' })).statusCode, 400);
  assert.equal((await sup('POST', `/api/room-vacancies/${v.id}/end`, { reason: 'patient admitted' })).statusCode, 403);
  const ended = await admin('POST', `/api/room-vacancies/${v.id}/end`, { reason: 'Patient admitted at 3 pm' });
  assert.equal(ended.statusCode, 200, ended.body);
  assert.equal(ended.json().vacancy.endReason, 'Patient admitted at 3 pm');
  assert.equal((await admin('POST', `/api/room-vacancies/${v.id}/end`, { reason: 'second time' })).statusCode, 409);
  assert.ok(await auditRow('room_vacancy_ended_by_admin', v.id));

  assert.equal((await admin('POST', `/api/room-vacancies/${v.id}/reject`, {})).statusCode, 400);
  const rejected = await admin('POST', `/api/room-vacancies/${v.id}/reject`, { reason: 'Patient was in the room all day' });
  assert.equal(rejected.statusCode, 200, rejected.body);
  assert.equal(rejected.json().vacancy.occupiedAt, ended.json().vacancy.occupiedAt, 'times are never edited');
  const all = (await admin('GET', '/api/room-vacancies?state=all&locationId=:room')).json().vacancies;
  const row = all.find((x) => x.id === v.id);
  const ids = async (q) => (await admin('GET', '/api/room-vacancies?state=all&locationId=:room' + q)).json().vacancies.map((x) => x.id);
  assert.ok((await ids('&from=:today&to=:today')).includes(v.id), 'began today (India date)');
  assert.ok(!(await ids('&from=:tomorrow')).includes(v.id));
  assert.ok(!(await ids('&to=2026-01-01')).includes(v.id));
  assert.deepEqual([row.status, row.rejectReason], ['REJECTED', 'Patient was in the room all day']);
  assert.match(row.rejectedByName, /Admin$/);
  assert.ok(await auditRow('room_vacancy_rejected', v.id));

  const undone = await admin('POST', `/api/room-vacancies/${v.id}/unreject`, {});
  assert.equal(undone.statusCode, 200, undone.body);
  assert.equal(undone.json().vacancy.rejectedAt, null);
  assert.equal((await admin('POST', `/api/room-vacancies/${v.id}/unreject`, {})).statusCode, 409);
  assert.ok(await auditRow('room_vacancy_unrejected', v.id));
  assert.equal(await prisma.roomVacancy.count({ where: { id: v.id } }), 1, 'nothing is deleted');
});

test('rejecting a running vacancy also ends it', { skip }, async () => {
  const v = (await mark()).json().vacancy;
  const res = await admin('POST', `/api/room-vacancies/${v.id}/reject`, { reason: 'Room was never empty' });
  assert.ok(res.json().vacancy.occupiedAt, 'ended');
  assert.equal((await sup('GET', '/api/room-vacancies/room?locationId=:room')).json().vacancy, null);
});

test('switched off later: no new marks, but a room already vacant can still be ended', { skip }, async () => {
  const v = (await mark()).json().vacancy;
  await setSwitch(A, false);
  try {
    const room = (await sup('GET', '/api/room-vacancies/room?locationId=:room')).json();
    assert.deepEqual([room.enabled, room.canMark, room.vacancy.id], [false, false, v.id]);
    assert.equal((await sup('POST', '/api/room-vacancies/occupied', { locationId: ':room' })).json().ended, 1);
  } finally { await setSwitch(A, true); }
});

test('only supervisors mark; only admins list, end and reject', { skip }, async () => {
  assert.equal((await as(A, 'ADMIN', 'POST', '/api/room-vacancies', { multipart: { locationId: ':room' } })).statusCode, 403);
  assert.equal((await admin('POST', '/api/room-vacancies/occupied', { locationId: ':room' })).statusCode, 403);
  assert.equal((await sup('GET', '/api/room-vacancies')).statusCode, 403);
  assert.equal((await sup('POST', '/api/room-vacancies/:vacancy/reject', { reason: 'wall test' })).statusCode, 403);
});

test('another hospital is refused: reading, marking, ending, listing', { skip }, async () => {
  const aCount = await prisma.roomVacancy.count({ where: { orgId: A.orgId } });
  const asB = (role, method, path, body) => call({ method, path, body }, { pathRefs: A, bodyRefs: A, caller: B, role });
  const tries = [
    await asB('SUPERVISOR', 'GET', '/api/room-vacancies/room?locationId=:vacantRoom'),
    await asB('SUPERVISOR', 'POST', '/api/room-vacancies', { multipart: { locationId: ':room' } }),
    await asB('SUPERVISOR', 'POST', '/api/room-vacancies/occupied', { locationId: ':vacantRoom' }),
    await asB('ADMIN', 'POST', '/api/room-vacancies/:vacancy/end', { reason: 'wall test' }),
    await asB('ADMIN', 'POST', '/api/room-vacancies/:vacancy/reject', { reason: 'wall test' })
  ];
  assert.deepEqual(tries.map((r) => r.statusCode), [404, 404, 404, 404, 404]);
  for (const r of tries) assert.ok(!r.body.includes(A.marker), 'nothing of hospital A in the answer');
  // B's list filtered by A's room: empty, never A's rows.
  for (const q of ['?locationId=:vacantRoom', '?state=all&locationId=:vacantRoom']) {
    const list = await asB('ADMIN', 'GET', '/api/room-vacancies' + q);
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json().vacancies, []);
  }
  assert.ok((await as(B, 'ADMIN', 'GET', '/api/room-vacancies?state=all')).json().vacancies.every((v) => v.roomName.includes(B.marker)));
  assert.equal(await prisma.roomVacancy.count({ where: { orgId: A.orgId } }), aCount);
  const open = await prisma.roomVacancy.findUnique({ where: { id: A.ids.vacancy } });
  assert.deepEqual([open.occupiedAt, open.rejectedAt], [null, null], 'hospital A\'s vacancy is untouched');
});

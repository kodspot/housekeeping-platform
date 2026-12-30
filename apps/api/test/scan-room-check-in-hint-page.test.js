'use strict';

// Scan screen, a ROOM scanned in a hospital where the floor's poster is the check-in (owner
// review 2026-12-30): the supervisor marked attendance on the room's card, opened the cleaning
// record and only there learned that the floor check-in was missing. The room's card must say
// so itself, and must not cost a request where nothing is missing or check-in is off.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const FLOOR = { id: 'floor-2', name: 'Floor 2', type: 'FLOOR' };
const ROOM = { id: 'room-201', name: 'ICU 201', type: 'ICU', parent: FLOOR };
const RULES = { required: true, selfie: 'FIRST_OF_DAY', roomQrChecksIn: false, lasts: 'WORK_SHIFT_END' };

async function scanRoom({ rules = RULES, checkIns = [], needed = { needed: true, floorId: 'floor-2', floorName: 'Main Building → Floor 2' }, loc = ROOM } = {}) {
  const p = openPage('supervisor-scan.html', {
    answer: ({ url }) => {
      if (url.startsWith('/locations/qr/')) return { body: loc };
      if (url.startsWith('/floor-check-ins/mine')) return { body: { rules, checkIns } };
      if (url.startsWith('/floor-check-ins/needed')) return { body: needed };
      if (url.startsWith('/attendance/work-shifts')) return { body: { shifts: [] } };
      if (url.startsWith('/attendance/my-worker')) return { body: { worker: { id: 'w1', name: 'Sup' }, attendance: { id: 'a1', status: 'PRESENT' } } };
      return null;
    }
  });
  await p.page.lookupCode('ICU201');
  await p.settle();
  const box = p.$('checkInSection');
  return {
    shown: box.style.display !== 'none',
    html: box.innerHTML,
    askedNeeded: p.requests.filter((r) => r.url.startsWith('/floor-check-ins/needed')).map((r) => r.url)
  };
}

test('a room whose floor is not checked in: the card names the floor and the poster', async () => {
  const r = await scanRoom();
  assert.equal(r.shown, true);
  assert.match(r.html, /Floor Check-in/);
  assert.match(r.html, /Not checked in on Main Building → Floor 2 yet/);
  assert.match(r.html, /floor's check-in poster/);
  assert.doesNotMatch(r.html, /<button/); // a room's QR does not check in here: nothing to press
  assert.deepEqual(r.askedNeeded, ['/floor-check-ins/needed?locationId=room-201']);
});

test('already checked in on the room\'s floor: nothing shown and nothing more asked', async () => {
  const r = await scanRoom({ checkIns: [{ id: 'c1', locationId: 'floor-2', active: true, floorName: 'Main Building → Floor 2', endsAt: '2026-12-30T12:00:00Z' }] });
  assert.equal(r.shown, false);
  assert.deepEqual(r.askedNeeded, []);
});

test('covered by a floor further up (Floor → Wing → Room): the server says not needed, nothing shown', async () => {
  const wing = { id: 'wing-a', name: 'Wing A', type: 'WING' };
  const r = await scanRoom({ loc: { ...ROOM, parent: wing }, needed: { needed: false } });
  assert.equal(r.shown, false);
  assert.equal(r.askedNeeded.length, 1);
});

test('floor check-in off (the live hospital): the room scan asks nothing more', async () => {
  const r = await scanRoom({ rules: { ...RULES, required: false } });
  assert.equal(r.shown, false);
  assert.deepEqual(r.askedNeeded, []);
});

test('"a room\'s QR counts": the check-in button stays, as before', async () => {
  const r = await scanRoom({ rules: { ...RULES, roomQrChecksIn: true } });
  assert.equal(r.shown, true);
  assert.match(r.html, /Check in on this room's floor/);
  assert.deepEqual(r.askedNeeded, []);
});

test('the floor\'s name is written as text, not as page code', async () => {
  const r = await scanRoom({ needed: { needed: true, floorId: 'floor-2', floorName: '<img src=x onerror=1>' } });
  assert.doesNotMatch(r.html, /<img/);
});

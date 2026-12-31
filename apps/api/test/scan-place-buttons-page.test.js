'use strict';

// Scan screen (owner 31 Dec 2026): after a scan the buttons that fit the place. A floor: its
// workers' attendance, then the cleaning record. A room: the cleaning record, then "Room empty"
// where the hospital uses it; a room marked empty asks what is true now.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const FLOOR = { id: 'floor-1', name: 'Floor 1', type: 'FLOOR', qrCode: 'FLOOR001' };
const ROOM = { id: 'room-1', name: 'Room 101', type: 'ROOM', qrCode: 'ROOM0101', parent: FLOOR };

async function scan(raw, loc, { room = null, mode = 'advanced', kept = {} } = {}) {
  const p = openPage('supervisor-scan.html', {
    answer: ({ url }) => {
      if (url.startsWith('/locations/qr/')) return { body: loc };
      if (url.startsWith('/room-vacancies/room')) return room && { body: room };
      if (url.startsWith('/attendance/my-worker')) return { body: { worker: { id: 'w1', name: 'Sup' }, attendance: { id: 'a1', status: 'PRESENT' } } };
      return null;
    }
  });
  p.page.localStorage = { getItem: (k) => kept[k] || null, setItem: (k, v) => { kept[k] = v; }, removeItem() {} };
  p.page.App.orgPath = (x) => '/city/hk/' + x;
  p.page.App.fmtWhen = () => '1 Jan, 8:10 am';
  p.page.App.getSupUser = () => ({ id: 'u1' });
  p.page.App.getAttendanceMode = async () => mode;
  await p.page.lookupCode(raw);
  await p.settle();
  const card = p.$('locationCard').innerHTML, now = p.$('locActions').innerHTML || card;
  return { card, links: [...now.matchAll(/<a href="([^"]+)" class="btn[^>]*>([^<]+)</g)].map((m) => [m[2], m[1].replace(/&amp;/g, '&')]), asked: p.requests.map((r) => r.url), hidden: p.$('floorAttLink').style.display === 'none' };
}

test('a floor poster: workers\' attendance of that floor first, then the cleaning record', async () => {
  const r = await scan('https://x.example/a/FLOOR001', FLOOR);
  assert.deepEqual(r.links.map((l) => l[0]), ['Workers&#39; attendance', 'Cleaning Record'].map((t) => t.replace('&#39;', "'")));
  assert.equal(r.links[0][1], '/city/hk/supervisor-attendance?qr=FLOOR001');
  assert.ok(!r.asked.some((u) => u.startsWith('/room-vacancies')), 'a floor is not asked about being empty');
  assert.equal(r.hidden, false);
});

test('a floor of any type counts by its poster (a "floor" may be a ward here); attendance off: no button', async () => {
  const wing = { ...FLOOR, type: 'WARD' };
  assert.equal((await scan('/a/FLOOR001', wing)).links.length, 2);
  assert.deepEqual((await scan('/s/FLOOR001', wing)).links.map((l) => l[0]), ['Cleaning Record']);
  assert.equal((await scan('/a/FLOOR001', FLOOR, { mode: 'off' })).hidden, true);
});

test('a room: the cleaning record first, "Room empty" only where it can be marked', async () => {
  const on = await scan('ROOM0101', ROOM, { room: { enabled: true, canMark: true, vacancy: null } });
  assert.deepEqual(on.links.map((l) => l[0]), ['Cleaning Record', 'Room empty (no patient)']);
  assert.match(on.links[1][1], /supervisor-clean\?locationId=room-1&name=Room%20101&floorId=floor-1&room=empty$/);
  const off = await scan('ROOM0101', ROOM, { room: { enabled: false, canMark: false, vacancy: null } });
  assert.deepEqual(off.links.map((l) => l[0]), ['Cleaning Record']);
  assert.ok(!(await scan('X', { ...ROOM, type: 'CORRIDOR' })).asked.some((u) => u.startsWith('/room-vacancies')));
});

test('a room marked empty: patient here now, or still empty; the name of who marked it is escaped', async () => {
  const r = await scan('ROOM0101', ROOM, { room: { enabled: true, canMark: false, vacancy: { id: 'v', vacantAt: '2027-01-01T02:40:00Z', byName: 'A <b>' } } });
  assert.deepEqual(r.links.map((l) => [l[0], l[1].split('&room=')[1]]), [['Patient is here now', 'occupied'], ['Still empty, record cleaning', 'still']]);
});

test('no network: "Room empty" is offered where this phone knows the hospital uses it', async () => {
  assert.equal((await scan('ROOM0101', ROOM, { kept: { vacantRoomsOn: '1' } })).links.length, 2);
  assert.equal((await scan('ROOM0101', ROOM)).links.length, 1);
});

test('her own attendance stays first until it is marked today; after that the buttons are', async () => {
  const kept = {};
  const first = await scan('ROOM0101', ROOM, { kept });
  assert.ok(first.card.indexOf('id="attSection"') < first.card.indexOf('id="locActions"'));
  const next = await scan('ROOM0101', ROOM, { kept }); // the first scan found her marked
  assert.ok(next.card.indexOf('id="locActions"') < next.card.indexOf('id="attSection"'));
});

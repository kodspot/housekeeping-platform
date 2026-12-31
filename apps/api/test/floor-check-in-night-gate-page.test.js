'use strict';

// Scan screen: "Check in on this floor" waits for the supervisor's own attendance. A night
// supervisor marks attendance before midnight (dated that day); after midnight the phone's
// date has moved on, so the button must also count yesterday's row while its night work
// shift is still running (as services/floor-check-in.js checkInEndsAt does), and only then.

process.env.TZ = 'Asia/Kolkata'; // the phone's own zone: the page reads its local clock

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const NIGHT = { id: 'ws-night', name: 'Night', startHour: 21, startMin: 0, endHour: 7, endMin: 0 };
const DAY = { id: 'ws-day', name: 'Day', startHour: 9, startMin: 0, endHour: 17, endMin: 0 };
const FLOOR = { id: 'floor-1', name: 'Floor 2', type: 'FLOOR', parent: null };

// The page at a fixed phone clock, with own attendance rows by India date.
async function scanFloorAt(iso, rowsByDate, { required = true } = {}) {
  const asked = [];
  const RealDate = Date;
  const at = RealDate.parse(iso);
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(at); }
    static now() { return at; }
  };
  let p;
  try {
    p = openPage('supervisor-scan.html', {
      answer: ({ url }) => {
        asked.push(url);
        if (url.startsWith('/locations/qr/')) return { body: FLOOR };
        if (url.startsWith('/floor-check-ins/mine')) return { body: { rules: { required, selfie: 'NONE', roomQrChecksIn: false, lasts: 'SHIFT_END' }, checkIns: [] } };
        if (url.startsWith('/attendance/work-shifts')) return { body: { shifts: [NIGHT, DAY] } };
        const m = /^\/attendance\/my-worker\?date=(\d{4}-\d{2}-\d{2})$/.exec(url);
        if (m) return { body: { worker: { id: 'w1', name: 'Sup' }, attendance: rowsByDate[m[1]] || null } };
        return null;
      }
    });
  } finally { globalThis.Date = RealDate; }
  await p.page.lookupCode('FLOOR2');
  await p.settle();
  const html = p.$('checkInSection').innerHTML;
  const own = p.$('attSection').innerHTML;
  const r = { enabled: /id="checkInBtn"(?![^>]*disabled)/.test(html), askedFirst: html.includes('Mark your own attendance above first') };
  Object.defineProperty(r, 'asked', { value: asked }); // not compared by deepEqual
  Object.defineProperty(r, 'own', { value: own });
  return r;
}
const row = (ws) => ({ id: 'a1', status: 'PRESENT', shift: 'GENERAL', workShiftId: ws.id, workShift: ws });

test('01:00: a night supervisor marked yesterday at 21:00 can check in on a new floor', async () => {
  const r = await scanFloorAt('2026-12-28T01:00:00+05:30', { '2026-12-27': row(NIGHT) });
  assert.deepEqual(r, { enabled: true, askedFirst: false });
});

test('00:01: just after midnight the night shift still counts', async () => {
  const r = await scanFloorAt('2026-12-28T00:01:00+05:30', { '2026-12-27': row(NIGHT) });
  assert.deepEqual(r, { enabled: true, askedFirst: false });
});

test('23:59: before midnight today\'s own row counts, as before', async () => {
  const r = await scanFloorAt('2026-12-27T23:59:00+05:30', { '2026-12-27': row(NIGHT) });
  assert.deepEqual(r, { enabled: true, askedFirst: false });
});

test('01:00: a day-shift supervisor with only yesterday\'s row must mark attendance first', async () => {
  const r = await scanFloorAt('2026-12-28T01:00:00+05:30', { '2026-12-27': row(DAY) });
  assert.deepEqual(r, { enabled: false, askedFirst: true });
});

test('07:30: once yesterday\'s night shift has ended, attendance is asked first again', async () => {
  const r = await scanFloorAt('2026-12-28T07:30:00+05:30', { '2026-12-27': row(NIGHT) });
  assert.deepEqual(r, { enabled: false, askedFirst: true });
});

test('no attendance at all: still asked first', async () => {
  const r = await scanFloorAt('2026-12-28T01:00:00+05:30', {});
  assert.deepEqual(r, { enabled: false, askedFirst: true });
});

test('floor check-in off (the default): no extra request for yesterday, the page stays as light; only between midnight and 5:30 is the evening before read', async () => {
  const mine = (r) => r.asked.filter((u) => u.startsWith('/attendance/my-worker'));
  assert.deepEqual(mine(await scanFloorAt('2026-12-28T05:31:00+05:30', { '2026-12-27': row(NIGHT) }, { required: false })), ['/attendance/my-worker?date=2026-12-28']);
  assert.deepEqual(mine(await scanFloorAt('2026-12-28T01:00:00+05:30', { '2026-12-27': row(NIGHT) }, { required: false })), ['/attendance/my-worker?date=2026-12-28', '/attendance/my-worker?date=2026-12-27']);
});

// The live hospital, 31 Dec 2026: rounds through the night, one 9 to 5 work shift, floor check-in off.
test('00:30: marked on the evening before, she is not asked to mark herself again for the new day; from 5:30 she is', async () => {
  const night = await scanFloorAt('2026-12-28T00:30:00+05:30', { '2026-12-27': row(DAY) }, { required: false });
  assert.match(night.own, /Your attendance for this night is marked/);
  assert.doesNotMatch(night.own, /attMarkBtn/);
  assert.match((await scanFloorAt('2026-12-28T05:31:00+05:30', { '2026-12-27': row(DAY) }, { required: false })).own, /attMarkBtn/);
  assert.match((await scanFloorAt('2026-12-28T00:30:00+05:30', {}, { required: false })).own, /attMarkBtn/, 'not marked: asked, as always');
});

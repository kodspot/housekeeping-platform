'use strict';

// "Patient is here now" and "Room empty" pressed on the Scan screen open the cleaning page with
// ?room=... (owner 31 Dec 2026). When the page cannot ask the office whether the room is empty,
// "Patient is here now" is still kept and sent; "Room empty" shows its photo button at once.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

async function open(room, vacancyAnswer) {
  const Real = globalThis.URLSearchParams;
  globalThis.URLSearchParams = class extends Real { constructor(s) { super(s || 'locationId=room-1&name=Ward%202&room=' + room); } };
  try {
    const p = openPage('supervisor-clean.html', { answer: ({ url }) => (url.startsWith('/room-vacancies/room') ? vacancyAnswer : null) });
    let pressed = 0;
    p.$('vacantOccupiedBtn').click = () => { pressed++; };
    const atOnce = p.$('cleanForm').style.display;
    await p.settle();
    return { p, pressed: () => pressed, atOnce };
  } finally {
    globalThis.URLSearchParams = Real;
  }
}

test('"Patient is here now" is sent also when the page cannot check the room', async () => {
  assert.equal((await open('occupied', { status: 500 })).pressed(), 1);
  assert.equal((await open('occupied', { body: { enabled: true, canMark: false, vacancy: { id: 'v', vacantAt: '2027-01-01T02:40:00Z' } } })).pressed(), 1);
  assert.equal((await open('still', { status: 500 })).pressed(), 0);
});

test('"Room empty" shows only the photo at once; a room that cannot be marked shows the cleaning form', async () => {
  const can = await open('empty', { body: { enabled: true, canMark: true, vacancy: null } });
  assert.equal(can.atOnce, 'none');
  assert.equal(can.p.$('cleanForm').style.display, 'none');
  const cannot = await open('empty', { body: { enabled: true, canMark: false, vacancy: null } });
  assert.equal(cannot.p.$('cleanForm').style.display, '');
  assert.equal(cannot.p.$('vacantMark').style.display, 'none');
});

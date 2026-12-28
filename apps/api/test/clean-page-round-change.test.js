'use strict';

// C1 (page part): the cleaning screen decides whether a reason is needed (the round is not the
// current one) only when it opens or the round is changed. Left open across the end of a round
// (Morning ends 14:00, Submit at 14:05), Submit went ahead with the reason box hidden; the server
// then asked for a reason the supervisor could not type, after the photos were sent.
// Now Submit checks again first: the reason box shows and nothing is sent until it is filled.
// Runs the page (public/supervisor-clean.html) in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

// The page needs ?locationId= in its address; the sandbox's address has none, so the page's
// URLSearchParams is given one while the page loads.
function openCleanPage() {
  const Real = globalThis.URLSearchParams;
  globalThis.URLSearchParams = class extends Real { constructor(s) { super(s || 'locationId=room-1&name=Ward%202'); } };
  try {
    return openPage('supervisor-clean.html');
  } finally {
    globalThis.URLSearchParams = Real;
  }
}

test('Submit after the round ended shows the reason box and sends nothing (C1)', async (t) => {
  // The phone's own clock (the page reads local time), 13:50: Morning is the current round.
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 8, 17, 13, 50).getTime() });
  const p = openCleanPage();
  await p.settle();
  const errors = [];
  p.page.App.showError = (_id, msg) => { errors.push(msg); };
  let confirms = 0;
  p.page.App.confirmDialog = async () => { confirms++; return false; }; // "Cancel": the test only needs to know Submit got this far
  p.page.document.querySelectorAll = (sel) => (sel === 'input[name=workers]:checked' ? [{ value: 'w1' }] : []);
  p.page._shiftConfigs = {
    MORNING: { startHour: 8, startMin: 0, endHour: 14, endMin: 0 },
    AFTERNOON: { startHour: 14, startMin: 0, endHour: 20, endMin: 0 }
  };
  p.$('photoInput').removeAttribute = () => {}; // the sandbox's elements have setAttribute only
  p.$('shift').value = 'MORNING';
  p.page.checkShiftMismatch(); // as when the round was chosen
  assert.equal(p.$('lateReasonWrap').style.display, 'none', 'on time: no reason box');
  p.page.photos = [{ name: 'p.jpg' }];

  t.mock.timers.setTime(new Date(2026, 8, 17, 14, 5).getTime()); // the screen stayed open
  await p.$('cleanForm').listeners.submit[0]({ preventDefault() {} });

  assert.equal(confirms, 0, 'stopped before "Submit cleaning record?": nothing saved or sent');
  assert.equal(p.$('lateReasonWrap').style.display, '', 'the reason box shows');
  assert.deepEqual(errors, ['Please provide a reason for cross-shift submission.']);

  // With the reason typed, Submit goes on as before.
  p.$('lateReason').value = 'Ward was busy with a patient';
  await p.$('cleanForm').listeners.submit[0]({ preventDefault() {} });
  assert.equal(confirms, 1);
});

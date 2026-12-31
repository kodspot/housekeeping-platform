'use strict';

// The phone's cleaning form, "Extra cleaning" (owner 2026-12-30): a room already cleaned in
// this round and cleaned again is sent with its reason, also from the waiting-records queue;
// a refusal for "already cleaned" ticks the box for the supervisor.
// Runs supervisor-clean.html and js/outbox.js's form builder in node.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openPage } = require('./page-sandbox');

async function open() {
  // The page needs a room in its address, as when it is opened from a scan.
  const Real = globalThis.URLSearchParams;
  globalThis.URLSearchParams = class extends Real { constructor(s) { super(s || 'locationId=room-1&name=Ward%202'); } };
  let p;
  try { p = openPage('supervisor-clean.html', { answer: () => ({ body: {} }) }); } finally { globalThis.URLSearchParams = Real; }
  await p.settle();
  p.page.FormData = class { constructor() { this.parts = {}; } append(k, v) { this.parts[k] = v; } };
  return p;
}

test('not ticked: nothing extra is sent; ticked: the chosen reason goes with the record', async () => {
  const p = await open();
  assert.equal(p.page.buildCleaningPayload([], '').extraReason, '');
  p.$('extraOn').checked = true;
  p.page.document.querySelector = (sel) => (sel === 'input[name=extraReason]:checked' ? { value: 'DISCHARGE' } : null);
  const payload = p.page.buildCleaningPayload(['w1'], '');
  assert.equal(payload.extraReason, 'DISCHARGE');
  const fd = p.page.buildCleaningFormData({ ...payload, clientRef: 'r1', submittedAt: 1 });
  assert.equal(fd.parts.extraReason, 'DISCHARGE');
  assert.equal('extraReason' in p.page.buildCleaningFormData({ ...payload, extraReason: '', clientRef: 'r1', submittedAt: 1 }).parts, false);
});

test('refused because the round already has its record: the box is ticked and the server\'s text is shown', async () => {
  const p = await open();
  let shown = '';
  p.page.App.showError = (id, msg) => { shown = msg; };
  p.page.showSubmitError({ data: { code: 'DUPLICATE_CLEANING', error: 'This location was already cleaned. If it was cleaned again, tick "Extra cleaning".' } });
  assert.equal(p.$('extraOn').checked, true);
  assert.equal(p.$('extraWrap').style.display, '');
  assert.match(shown, /tick "Extra cleaning"/);
  assert.doesNotMatch(shown, /ask your admin/);
});

test('the waiting-records queue sends the reason too, and keeps why a record was refused', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'outbox.js'), 'utf8');
  assert.match(src, /if \(item\.extraReason\) fd\.append\('extraReason', item\.extraReason\)/);
  assert.match(src, /item\.code = \(data && data\.code\) \|\| null/);
  for (const page of ['supervisor-attendance', 'supervisor-clean', 'supervisor-my-day', 'supervisor-scan', 'supervisor-tickets']) {
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', page + '.html'), 'utf8'), /\/js\/outbox\.js\?v=13"/, page);
  }
});

// Review, 30 Dec: a reason nobody chose must never be saved.
test('review: the box ticked without a reason: nothing is assumed, and Submit asks for the reason', async () => {
  const p = await open();
  p.$('extraOn').checked = true; // as after a refusal for "already cleaned"
  assert.equal(p.page.extraReasonValue(), '', 'no reason chosen yet');
  assert.doesNotMatch(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'supervisor-clean.html'), 'utf8'), /name="extraReason" value="\w+" checked/, 'no reason is pre-chosen in the form');
  let shown = '';
  p.page.App.showError = (id, msg) => { shown = msg; };
  const sentBefore = p.requests.length;
  await p.$('cleanForm').listeners.submit[0]({ preventDefault() {} });
  assert.match(shown, /Choose why the room was cleaned again/);
  assert.equal(p.requests.length, sentBefore, 'nothing was sent');
});

// Second review, 31 Dec: a refused record of yesterday afternoon opened again at 08:30.
test('review: a refused record opened again the next morning keeps its own round and its press time', async () => {
  const p = await open();
  const now = Date.parse('2026-09-18T08:30:00'), pressedAt = Date.parse('2026-09-17T16:30:00');
  p.page.Date = class extends Date { constructor(...a) { if (a.length) super(...a); else super(now); } static now() { return now; } };
  p.page.draftReady = Promise.resolve({ shift: 'AFTERNOON', pressedAt });
  p.page.reopenedPress = { at: pressedAt, shift: 'AFTERNOON' };
  await p.page.loadShiftConfig();
  assert.equal(p.$('shift').value, 'AFTERNOON', 'not today\'s Morning');
  assert.equal(p.page.pressTime(p.$('shift').value), pressedAt);
  p.page.draftReady = Promise.resolve({ shift: 'AFTERNOON' }); // no press kept: only rounds that have begun, as before
  await p.page.loadShiftConfig();
  assert.equal(p.$('shift').value, 'MORNING');
});

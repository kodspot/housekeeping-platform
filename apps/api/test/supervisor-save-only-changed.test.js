'use strict';

// Supervisor Attendance, Save (owner decisions 2026-12-30; bugs A9 and A10).
// Save used to send every worker on the floor's list: each Save rewrote who recorded the
// earlier marks and asked again for every saved no-photo reason. Now only new or changed
// marks are sent; a worker already saved and left as she is, is not touched or asked about.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const ASHA = 'aaaaaaaa-0000-4000-8000-000000000001';
const RAVI = 'aaaaaaaa-0000-4000-8000-000000000002';
const NINA = 'aaaaaaaa-0000-4000-8000-000000000003';
const REASON = 'No-selfie reason: camera broken';

// checked: the option ticked on each worker's card (default: Present, as drawn for a saved
// Present row and for a new worker).
async function saveWith(rows, { checked = {}, photos = {}, mode = true } = {}) {
  const p = openPage('supervisor-attendance.html', {
    answer: (req) => (req.url === '/attendance/bulk' ? { body: { success: true } } : null)
  });
  await p.settle();
  const prompts = [];
  const confirms = [];
  p.page.App.promptDialog = async (msg) => { prompts.push(msg); return 'phone off'; };
  p.page.App.confirmDialog = async (msg) => { confirms.push(msg); return true; };
  p.page.document.querySelector = (sel) => {
    const m = /^input\[name="att_([^"]+)"\]:checked$/.exec(sel);
    return m ? { value: checked[m[1]] || 'PRESENT' } : null;
  };
  p.$('dateSelect').value = '2026-09-17';
  p.page.advancedMode = mode;
  p.page.workers = rows;
  p.page.workerPhotos = photos;
  await p.page.submitAttendance();
  const bulk = p.requests.find((r) => r.url === '/attendance/bulk');
  return { prompts, confirms, toasts: p.toasts, records: bulk ? bulk.body.records : null };
}
const saved = (id, name, more = {}) => ({ worker: { id, name }, status: 'PRESENT', note: null, photoUrl: '/images/uploads/o/p.webp', ...more });
const fresh = (id, name) => ({ worker: { id, name }, status: null, note: null, photoUrl: null });

test('adding a late worker sends only her: the saved workers are not sent again', async () => {
  const r = await saveWith([saved(ASHA, 'Asha'), saved(RAVI, 'Ravi', { photoUrl: null, note: REASON }), fresh(NINA, 'Nina')]);
  assert.deepEqual(r.records.map((x) => x.workerId), [NINA]);
  assert.equal(r.prompts.length, 1, 'asked once, for Nina only');
  assert.match(r.prompts[0], /Nina/);
  assert.match(r.confirms[0], /^Save attendance for 1 worker\?/);
});

test('a changed mark is sent, and only that one', async () => {
  const r = await saveWith([saved(ASHA, 'Asha'), saved(RAVI, 'Ravi')], { checked: { [RAVI]: 'ABSENT' } });
  assert.deepEqual(r.records.map((x) => [x.workerId, x.status]), [[RAVI, 'ABSENT']]);
});

test('a photo taken now for a saved worker sends her mark with it, and wipes the old reason', async () => {
  const r = await saveWith([saved(RAVI, 'Ravi', { photoUrl: null, note: REASON })], { photos: { [RAVI]: { size: 1 } } });
  assert.deepEqual(r.records.map((x) => x.workerId), [RAVI]);
  assert.equal(r.prompts.length, 0);
  assert.ok(!r.records[0].note);
});

test('absent changed to present needs a photo or a reason, as before', async () => {
  const r = await saveWith([saved(ASHA, 'Asha', { status: 'ABSENT', photoUrl: null })]);
  assert.equal(r.prompts.length, 1);
  assert.equal(r.records[0].note, 'No-selfie reason: phone off');
});

test('nothing new and nothing changed: nothing is sent', async () => {
  const r = await saveWith([saved(ASHA, 'Asha'), saved(RAVI, 'Ravi', { photoUrl: null, note: REASON })]);
  assert.equal(r.records, null);
  assert.equal(r.prompts.length, 0);
  assert.equal(r.toasts[r.toasts.length - 1].msg, 'No attendance to save');
});

test('basic mode (no photos): the same rule, no reason asked', async () => {
  const r = await saveWith([saved(ASHA, 'Asha', { photoUrl: null }), fresh(NINA, 'Nina')], { mode: false });
  assert.deepEqual(r.records.map((x) => x.workerId), [NINA]);
  assert.equal(r.prompts.length, 0);
});

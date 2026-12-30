'use strict';

// Supervisor Attendance, Save (owner 2026-12-30): an old page must not undo a newer mark.
// The page says what it last showed for each worker (`was`), asks a reason when a saved mark
// is changed, and tells the supervisor which marks the server kept.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const RAVI = 'aaaaaaaa-0000-4000-8000-000000000002';
const NINA = 'aaaaaaaa-0000-4000-8000-000000000003';

async function saveWith(rows, { checked = {}, answer = { success: true }, typed = 'he came at 10' } = {}) {
  const p = openPage('supervisor-attendance.html', {
    answer: (req) => (req.url === '/attendance/bulk' ? { body: answer } : null)
  });
  await p.settle();
  const prompts = [], told = [];
  p.page.App.promptDialog = async (msg) => { prompts.push(msg); return typed; };
  p.page.App.confirmDialog = async () => true;
  p.page.chooseDialog = async (msg) => { told.push(msg); return 'ok'; };
  p.page.document.querySelector = (sel) => {
    const m = /^input\[name="att_([^"]+)"\]:checked$/.exec(sel);
    return m ? { value: checked[m[1]] || 'PRESENT' } : null;
  };
  p.$('dateSelect').value = '2026-09-17';
  p.page.advancedMode = false;
  p.page.workers = rows;
  p.page.workerPhotos = {};
  p.requests.length = 0;
  await p.page.submitAttendance();
  const bulk = p.requests.find((r) => r.url === '/attendance/bulk');
  return { prompts, told, toasts: p.toasts.map((t) => t.msg), body: bulk ? bulk.body : null, successMsg: p.$('successMsg').textContent || '' };
}
const saved = (id, name, status = 'PRESENT') => ({ worker: { id, name }, status, note: null, photoUrl: null });
const fresh = (id, name) => ({ worker: { id, name }, status: null, note: null, photoUrl: null });

test('every mark sent says what the page showed: no mark, or the saved status', async () => {
  const r = await saveWith([fresh(NINA, 'Nina'), saved(RAVI, 'Ravi', 'ABSENT')], { checked: { [RAVI]: 'PRESENT' } });
  assert.deepEqual(Array.from(r.body.records, (x) => [x.workerId, x.status, x.was]), [[NINA, 'PRESENT', null], [RAVI, 'PRESENT', 'ABSENT']]);
});

test('changing a saved mark asks for a reason and sends it; new marks ask nothing', async () => {
  const r = await saveWith([fresh(NINA, 'Nina'), saved(RAVI, 'Ravi', 'ABSENT')], { checked: { [RAVI]: 'PRESENT' } });
  assert.equal(r.prompts.length, 1);
  assert.match(r.prompts[0], /^You are changing the saved mark of Ravi\./);
  assert.equal(r.body.reason, 'he came at 10');

  const onlyNew = await saveWith([fresh(NINA, 'Nina')]);
  assert.equal(onlyNew.prompts.length, 0);
  assert.equal(onlyNew.body.reason, undefined);
});

test('no reason typed: nothing is sent', async () => {
  const r = await saveWith([saved(RAVI, 'Ravi', 'ABSENT')], { checked: { [RAVI]: 'PRESENT' }, typed: '  ' });
  assert.equal(r.body, null);
  assert.ok(r.toasts.includes('A reason is needed to change a saved mark'));
});

test('a mark the server kept is named to the supervisor, and the page stays on the list', async () => {
  const r = await saveWith([fresh(RAVI, 'Ravi'), fresh(NINA, 'Nina')], {
    answer: { success: true, attendanceIdsByWorker: { [NINA]: 'att-n' }, kept: [{ workerId: RAVI, status: 'ABSENT', by: 'Admin', at: '2026-09-17T03:50:00.000Z', locked: true }] }
  });
  assert.equal(r.told.length, 1);
  assert.match(r.told[0], /^Ravi was marked Absent by Admin at 9:20am\. Kept\. Only the admin can change it\./);
  assert.equal(r.successMsg, '', 'no "Marked attendance for 2 workers" screen');

  const allSaved = await saveWith([fresh(NINA, 'Nina')], { answer: { success: true, kept: [] } });
  assert.equal(allSaved.told.length, 0);
  assert.equal(allSaved.successMsg, 'Marked attendance for 1 worker');
});

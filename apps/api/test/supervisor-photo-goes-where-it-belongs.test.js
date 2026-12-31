'use strict';

// Supervisor Attendance in mode Advanced, without clock times (the live hospital's way of working;
// second review of 31 Dec 2026): a photo never lands on a mark it was not taken for, a selfie that
// did not arrive is asked for again, and a slow camera is shown when it starts after all.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const ASHA = 'aaaaaaaa-0000-4000-8000-000000000001', RAVI = 'aaaaaaaa-0000-4000-8000-000000000002', ME = 'aaaaaaaa-0000-4000-8000-00000000000a';

async function open(answer) {
  const p = openPage('supervisor-attendance.html', { answer });
  await p.settle();
  p.$('dateSelect').value = '2026-09-17';
  p.page.advancedMode = true;
  p.page.clockTimes = false;
  p.uploads = [];
  p.page.uploadAttPhoto = async (id) => { p.uploads.push(id); return { ok: true }; };
  p.page.App.confirmDialog = async () => true;
  p.page.App.promptDialog = async () => 'went home';
  p.page.chooseDialog = async () => 'ok';
  return p;
}
const row = (id, name, status, more = {}) => ({ worker: { id, name }, status, note: null, photoUrl: null, ...more });
const tick = (p, checked) => {
  p.page.document.querySelector = (sel) => { const m = /^input\[name="att_([^"]+)"\]:checked$/.exec(sel); return m ? { value: checked[m[1]] || 'PRESENT' } : null; };
};

test('the server kept someone else\'s mark: her photo is not put on it', async () => {
  const p = await open((req) => {
    if (req.url === '/attendance/bulk') return { body: { success: true, attendanceIdsByWorker: { [RAVI]: 'row-ravi' }, kept: [{ workerId: ASHA, status: 'HALF_DAY', by: 'Meena' }] } };
    if (req.url.startsWith('/attendance?')) return { body: { records: [{ worker: { id: ASHA }, attendanceId: 'row-asha' }] } };
    return null;
  });
  p.page.workers = [row(ASHA, 'Asha', null), row(RAVI, 'Ravi', null)];
  p.page.workerPhotos = { [ASHA]: { size: 1 }, [RAVI]: { size: 1 } };
  tick(p, {});
  await p.page.submitAttendance();
  assert.deepEqual(p.uploads, ['row-ravi']);
});

test('Present to Absent with a photo still waiting: the reason is asked, the photo does not go to the Absent mark', async () => {
  const p = await open((req) => (req.url === '/attendance/bulk' ? { body: { success: true, attendanceIdsByWorker: { [RAVI]: 'row-ravi' } } } : null));
  p.page.workers = [row(RAVI, 'Ravi', 'PRESENT')];
  p.page.workerPhotos = { [RAVI]: { size: 1 } };
  tick(p, { [RAVI]: 'ABSENT' });
  await p.page.submitAttendance();
  assert.equal(p.requests.find((r) => r.url === '/attendance/bulk').body.reason, 'went home');
  assert.deepEqual(p.uploads, []);
});

test('Absent to Present with a photo taken now: the photo says why, as before', async () => {
  const p = await open((req) => (req.url === '/attendance/bulk' ? { body: { success: true, attendanceIdsByWorker: { [RAVI]: 'row-ravi' } } } : null));
  p.page.workers = [row(RAVI, 'Ravi', 'ABSENT')];
  p.page.workerPhotos = { [RAVI]: { size: 1 } };
  tick(p, {});
  await p.page.submitAttendance();
  assert.equal(p.requests.find((r) => r.url === '/attendance/bulk').body.reason, 'Ravi: photo taken now');
  assert.deepEqual(p.uploads, ['row-ravi']);
});

test('her own selfie did not arrive: asked again on the next floor; once it or a reason is saved, never again', async () => {
  let saved = { id: 'mine', status: 'PRESENT', photoUrl: null, note: null };
  const p = await open((req) => (req.url.startsWith('/attendance/my-worker') ? { body: { worker: { id: ME, name: 'Sup' }, attendance: saved } } : null));
  let asked = 0;
  p.page.openSupCamWithCallback = (_id, done) => { asked++; done(true, { size: 1 }); };
  await p.page.maybeAutoSelfCheckinAndPunch();
  assert.deepEqual([asked, p.uploads], [1, ['mine']]);
  assert.equal(Object.keys(p.page.workerPhotos).length, 0, 'her selfie never waits among the team\'s photos');
  for (const more of [{ photoUrl: '/images/uploads/o/p.webp' }, { note: 'No-selfie reason: camera broken' }]) {
    saved = { id: 'mine', status: 'PRESENT', photoUrl: null, note: null, ...more };
    await p.page.maybeAutoSelfCheckinAndPunch();
  }
  assert.equal(asked, 1);
});

test('the admin\'s mark under another round is locked on her list from the start', async () => {
  const p = await open(() => null);
  const list = [row(ASHA, 'Asha', null)];
  p.page.mergeMissingAttendanceFromFallback(list, [row(ASHA, 'Asha', 'ABSENT', { adminLocked: true, shift: 'MORNING' })]);
  p.page.workers = list;
  assert.equal(p.page.setByAdmin(ASHA), true);
});

test('a camera that starts late is shown; one that answers after the window was closed is switched off', async () => {
  const p = await open(() => null);
  const streams = [];
  const start = () => { let give; const s = { stopped: false, getTracks: () => [{ stop() { s.stopped = true; } }] }; streams.push(s); p.page.tryStartSupCamera = () => new Promise((r) => { give = () => r(s); }); return () => { give(); return p.settle(); }; };
  let arrives = start();
  p.page.openSupCamWithCallback(ASHA, null, 'environment');
  p.page.showSupCamProblem('The camera did not start.'); // what the 7-second timer does
  await arrives();
  assert.deepEqual([p.$('supCamHelp').style.display, p.$('supCamSnap').style.display, streams[0].stopped], ['none', '', false]);
  p.page.supCamClose();
  arrives = start();
  p.page.openSupCamWithCallback(ASHA, null, 'environment');
  p.page.supCamClose();
  await arrives();
  assert.equal(streams[1].stopped, true);
});

// ── Last review of the final change (31 Dec 2026) ──
test('an old "camera not working" reason does not stand for a later change to Absent: the reason is asked', async () => {
  const p = await open((req) => (req.url === '/attendance/bulk' ? { body: { success: true } } : null));
  p.page.workers = [row(RAVI, 'Ravi', 'PRESENT', { note: 'No-selfie reason: Camera not working: broken' })];
  p.page.noSelfieReasons = { [RAVI]: 'Camera not working: broken' };
  tick(p, { [RAVI]: 'ABSENT' });
  await p.page.submitAttendance();
  assert.equal(p.requests.find((r) => r.url === '/attendance/bulk').body.reason, 'went home');
});

test('the admin has marked her Present: she is not asked for a selfie at every floor', async () => {
  const p = await open((req) => (req.url.startsWith('/attendance/my-worker') ? { body: { worker: { id: ME, name: 'Sup' }, attendance: { id: 'mine', status: 'PRESENT', source: 'admin', photoUrl: null, note: null } } } : null));
  let asked = 0;
  p.page.App.confirmDialog = async () => { asked++; return false; };
  await p.page.maybeAutoSelfCheckinAndPunch();
  assert.equal(asked, 0);
});

test('at 05:00 the page stays on last night only while she has not marked the new day', async () => {
  for (const [today, opensOn] of [[null, '2026-09-17'], [{ status: 'PRESENT' }, '2026-09-18']]) {
    const p = await open((req) => (req.url.startsWith('/attendance/my-worker') ? { body: { worker: { id: ME }, attendance: req.url.endsWith('2026-09-17') ? { status: 'PRESENT' } : today } } : null));
    p.page.getISTNow = () => new Date('2026-09-18T05:00:00Z'); // the page's India clock, read with getUTC...
    p.$('dateSelect').value = '2026-09-18';
    await p.page.stayOnTheNight();
    assert.equal(p.$('dateSelect').value, opensOn);
  }
});

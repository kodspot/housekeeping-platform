'use strict';

// BUGS.md D8. The visitor pages' offline lists (QR attendance in attendance.html, nursing reports
// in scan.html) counted any 2xx answer as delivered, so a Wi-Fi sign-in page answering 200 dropped
// a waiting item; only the app's own JSON answer counts now (as M57). And some saves swallowed
// their errors: with the phone's store full the page still said "Saved offline". Now the error is
// logged and the visitor is told the truth.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, json, tick } = require('./visitor-page-sandbox');

const ATT = 'kodspot_att_queue';
const NURSING = 'kodspot_nursing_queue';
const wifiLogin = () => new Response('<!DOCTYPE html><title>Sign in</title>', { status: 200, headers: { 'content-type': 'text/html' } });
const noNetwork = async () => { throw new TypeError('Failed to fetch'); };

// A phone whose store is full: saving `key` fails, as Chrome's QuotaExceededError does.
class FullFor extends Map {
  constructor(key) { super(); this.key = key; }
  set(k, v) { if (k === this.key) throw new Error('QuotaExceededError'); return super.set(k, v); }
}

function openAttendance({ store, answer }) {
  return openPage('attendance.html', {
    pathname: '/a/ROOM0001',
    store,
    fetch: async (url) => {
      if (url.startsWith('/api/public/location/')) return json(200, { name: 'Ward 1', type: 'ROOM', orgName: 'Test Hospital', attendanceMode: 'advanced' });
      if (url.startsWith('/api/public/attendance/workers')) return json(200, { date: '2026-12-25', workers: [{ id: 'w1', name: 'Asha' }], availableWorkShifts: [] });
      return answer();
    }
  });
}

function openScan({ store, type = 'ROOM', modules = ['hk'], answer, status = () => json(200, { status: 'OPEN' }) }) {
  return openPage('scan.html', {
    pathname: '/s/ROOM0001',
    store,
    fetch: async (url) => {
      if (url.endsWith('/children')) return json(200, []);
      if (url.startsWith('/api/public/location/')) return json(200, { id: 'loc-1', name: 'Ward 1', type, orgName: 'Test Hospital', orgSlug: 'test', enabledModules: modules });
      if (url.startsWith('/api/public/ticket-status/')) return status();
      return answer();
    }
  });
}
const pick = (issue) => ({ target: { closest: () => ({ dataset: { issue }, classList: { add() {} } }) } });

test('QR attendance: a Wi-Fi login page answering the resend does not drop the saved mark', async () => {
  const mark = { locationCode: 'ROOM0001', workerId: 'w1', workerName: 'Asha', workShiftId: null, clientRequestId: 'att-1766640000000-w1', savedAt: 1766640000000 };
  const page = openAttendance({ store: new Map([[ATT, JSON.stringify([mark])]]), answer: wifiLogin });
  await tick();
  assert.deepEqual(JSON.parse(page.store.get(ATT)), [mark]);
});

test('nursing: a Wi-Fi login page answering the retry does not drop the saved report', async () => {
  const report = { data: { locationId: 'loc-1', issueType: 'SPILL', nurseName: 'Nurse Asha', nurseEmployeeId: '', description: '' }, savedAt: Date.now() };
  const page = openScan({ store: new Map([[NURSING, JSON.stringify([report])]]), answer: wifiLogin });
  await tick();
  assert.deepEqual(JSON.parse(page.store.get(NURSING)), [report]);
});

test('QR attendance: offline with the phone store full, the page does not say "Saved offline"', async () => {
  const page = openAttendance({ store: new FullFor(ATT), answer: noNetwork });
  await tick();
  page.window.navigator.onLine = false;
  page.el('attWorkerList').onclick({ target: { closest: () => ({ dataset: { wid: 'w1', wname: 'Asha' }, classList: { add() {}, contains: () => false } }) } });
  await tick();
  page.el('attSnapBtn').handlers.click[0]();
  await page.el('attSubmitBtn').handlers.click[0]();
  assert.equal(page.el('attError').textContent, 'Could not save on this phone. Try again with network.');
  assert.equal(page.el('attSubmitBtn').disabled, false, 'the worker can press again');
  assert.ok(page.logged.some((a) => a.some((x) => x instanceof Error && /Quota/.test(x.message))), 'the real error is logged');
});

test('QR attendance: offline with room on the phone, still "Saved offline" (unchanged)', async () => {
  const page = openAttendance({ store: new Map(), answer: noNetwork });
  await tick();
  page.window.navigator.onLine = false;
  page.el('attWorkerList').onclick({ target: { closest: () => ({ dataset: { wid: 'w1', wname: 'Asha' }, classList: { add() {}, contains: () => false } }) } });
  await tick();
  page.el('attSnapBtn').handlers.click[0]();
  await page.el('attSubmitBtn').handlers.click[0]();
  assert.equal(page.el('attError').textContent, 'Saved offline. Will submit automatically when connected.');
  assert.equal(JSON.parse(page.store.get(ATT)).length, 1);
});

async function sendNursingOffline(store) {
  const page = openScan({ store, type: 'FLOOR', modules: ['hk', 'nursing'], answer: noNetwork });
  await tick();
  page.el('nursingLocation').value = 'loc-1';
  page.el('nursingIssueGrid').handlers.click[0](pick('SPILL'));
  page.el('nurseNameField').value = 'Nurse Asha';
  await page.el('nursingSubmitBtn').handlers.click[0]();
  return page;
}

test('nursing: no network with the phone store full, the page does not say "Saved offline"', async () => {
  const page = await sendNursingOffline(new FullFor(NURSING));
  assert.equal(page.el('nursingFormError').textContent, 'Could not save on this phone. Try again with network.');
  assert.equal(page.el('nursingSubmitBtn').disabled, false, 'the nurse can press again');
  assert.ok(page.logged.some((a) => a.some((x) => x instanceof Error && /Quota/.test(x.message))), 'the real error is logged');
});

test('nursing: no network with room on the phone, still "Saved offline" (unchanged)', async () => {
  const page = await sendNursingOffline(new Map());
  assert.equal(page.el('nursingFormError').textContent, 'Saved offline. Will retry when connection is restored.');
  assert.equal(JSON.parse(page.store.get(NURSING)).length, 1);
});

const taken = () => json(200, { success: true, ticket: { id: 'abcdef12-0000-4000-8000-000000000001', title: 'Room Not Clean — Ward 1', location: 'Ward 1', createdAt: new Date().toISOString() } });
async function sendComplaint(opts) {
  const page = openScan({ answer: taken, ...opts });
  await tick();
  page.el('issueGrid').handlers.click[0](pick('NOT_CLEAN'));
  await page.el('submitBtn').handlers.click[0]();
  await tick();
  return page;
}

test('complaint: a ticket the phone cannot keep for its status page is logged', async () => {
  const page = await sendComplaint({ store: new FullFor('kodspot_tickets') });
  assert.ok(page.logged.some((a) => a.some((x) => x instanceof Error && /Quota/.test(x.message))), JSON.stringify(page.logged));
});

test('complaint: a status check that fails is logged', async () => {
  const page = await sendComplaint({ status: wifiLogin });
  assert.ok(page.logged.some((a) => a.some((x) => x instanceof Error)), JSON.stringify(page.logged));
});

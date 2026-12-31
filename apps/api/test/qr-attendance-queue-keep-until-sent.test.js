'use strict';

// BUGS.md D7. The QR attendance page (public/attendance.html) emptied its whole offline list
// before resending it. If Chrome was closed while a resend waited for its answer (common on 2 GB
// phones), those marks were gone. Each mark now stays on the phone until its own answer comes;
// sending one twice is safe because the server ignores a repeated clientRequestId.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, json, tick } = require('./visitor-page-sandbox');

const KEY = 'kodspot_att_queue';
const TODAY = Date.now(); // only a mark saved today is sent
const saved = (workerId) => ({ locationCode: 'ROOM0001', workerId, workerName: 'Asha', workShiftId: null,
  clientRequestId: 'att-1766640000000-' + workerId, savedAt: TODAY });

function open({ queue, mark }) {
  const sent = [];
  const page = openPage('attendance.html', {
    pathname: '/a/ROOM0001',
    store: new Map([[KEY, JSON.stringify(queue)]]),
    fetch: async (url, opts = {}) => {
      if (url.startsWith('/api/public/location/')) return json(200, { name: 'Ward 1', type: 'ROOM', orgName: 'Test Hospital', attendanceMode: 'advanced' });
      if (url.startsWith('/api/public/attendance/workers')) return json(200, { date: '2026-12-25', workers: [{ id: 'w1', name: 'Asha' }], availableWorkShifts: [] });
      sent.push(opts.body);
      return mark(opts.body);
    }
  });
  return { ...page, sent, waiting: () => JSON.parse(page.store.get(KEY) || '[]') };
}

test('a saved mark stays on the phone while its resend waits for the answer', async () => {
  let answer;
  const page = open({ queue: [saved('w1'), saved('w2')], mark: () => new Promise((r) => { answer = r; }) });
  await tick();
  assert.equal(page.sent.length, 2, 'both sent when the page opens');
  // Chrome closed now: what is stored is what the next page open will send.
  assert.deepEqual(page.waiting(), [saved('w1'), saved('w2')], 'nothing leaves the phone before its answer');
  answer(json(200, { success: true }));
});

test('each mark leaves the phone on its own answer; the order of the rest is kept', async () => {
  const answers = {};
  const page = open({ queue: [saved('w1'), saved('w2'), saved('w3')],
    mark: (body) => new Promise((r) => { answers[body.get('workerId')] = r; }) });
  await tick();
  answers.w2(json(200, { success: true }));
  await tick();
  assert.deepEqual(page.waiting(), [saved('w1'), saved('w3')]);
  answers.w1(json(200, { success: true, duplicate: true }));
  answers.w3(json(503, { error: 'busy' }));
  await tick();
  assert.deepEqual(page.waiting(), [saved('w3')], 'a mark the server could not take stays, once');
});

test('signal back while a resend still waits: the same mark is not sent a second time', async () => {
  const answers = [];
  const page = open({ queue: [saved('w1')], mark: () => new Promise((r) => { answers.push(r); }) });
  await tick();
  assert.equal(page.sent.length, 1);
  page.fire('online'); // signal dropped and came back while the first send waits on slow 3G
  await tick();
  assert.equal(page.sent.length, 1, 'two copies at the same moment could both pass the server repeat check');
  answers[0](json(503, { error: 'busy' }));
  await tick();
  page.fire('online'); // answered and kept: the next 'online' sends it again
  await tick();
  assert.equal(page.sent.length, 2);
  answers[1](json(200, { success: true }));
  await tick();
  assert.deepEqual(page.waiting(), []);
});

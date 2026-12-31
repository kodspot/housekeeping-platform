'use strict';

// Master audit M19 (BUGS.md D3 follow-up). A worker's QR attendance mark saved on the phone
// ("Saved offline", public/attendance.html) was thrown away when the server answered the resend
// with an error (deploy gap 502/503, rate limit 429): the list was emptied first and a mark was
// put back only when the network itself failed. Same rule as the nursing queue in scan.html
// (D4): kept on 5xx, 429 and no answer; a refusal (4xx) is final and logged.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, json, tick } = require('./visitor-page-sandbox');

const KEY = 'kodspot_att_queue';
const TODAY = Date.now(); // only a mark saved today is sent
const saved = (workerId) => ({ locationCode: 'ROOM0001', workerId, workerName: 'Asha', workShiftId: null,
  clientRequestId: 'att-1766640000000-' + workerId, savedAt: TODAY });

// The attendance page for room ROOM0001 (advanced mode) with marks saved on the phone;
// `mark` answers their resend (POST /attendance/mark) when the page opens.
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

test('a saved mark stays on the phone when the server cannot take it (5xx, 429); a sent one leaves', async () => {
  for (const status of [500, 502, 503, 429]) {
    const page = open({
      queue: [saved('w1'), saved('w2')],
      mark: async (body) => (body.get('workerId') === 'w1'
        ? new Response('<html>Bad gateway</html>', { status, headers: { 'content-type': 'text/html' } })
        : json(200, { success: true }))
    });
    await tick();
    assert.equal(page.sent.length, 2, 'both sent when the page opens');
    assert.deepEqual(page.waiting(), [saved('w1')], `after a ${status}, only the mark not taken is kept`);
  }
});

test('a saved mark stays on the phone when the resend gets no answer (unchanged)', async () => {
  const page = open({ queue: [saved('w1')], mark: async () => { throw new TypeError('Failed to fetch'); } });
  await tick();
  assert.equal(page.sent.length, 1);
  assert.deepEqual(page.waiting(), [saved('w1')]);
});

test('a saved mark the server refuses (4xx) is not sent again, and the refusal is logged', async () => {
  const page = open({ queue: [saved('w1')], mark: async () => json(404, { error: 'Worker not found' }) });
  await tick();
  assert.deepEqual(page.waiting(), [], 'sending it again cannot help');
  assert.ok(page.logged.some((args) => args.includes(404)), `refusal logged: ${JSON.stringify(page.logged)}`);
});

// The server files a mark under the day it arrives (31 Dec 2026).
test('a mark saved on an earlier day is not sent: it would mark the wrong day', async () => {
  const page = open({ queue: [{ ...saved('w1'), savedAt: TODAY - 2 * 86400000 }, saved('w2')], mark: async () => json(200, { success: true }) });
  await tick();
  assert.deepEqual(page.sent.map((b) => b.get('workerId')), ['w2']);
  assert.deepEqual(page.waiting().map((m) => m.workerId), ['w1'], 'not thrown away unseen: the page says so, and OK takes it off the phone');
});

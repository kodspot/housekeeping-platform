'use strict';

// D7n (as D7 for the QR attendance page). The nursing offline list in public/scan.html was emptied
// before resending it, so reports were lost if Chrome was closed while a resend waited for its
// answer (common on 2 GB phones). Each report now stays on the phone until its own answer comes;
// sending one twice is safe because the server saves one ticket per clientRef (M23).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, json, tick } = require('./visitor-page-sandbox');

const KEY = 'kodspot_nursing_queue';
const NOW = Date.now();
const saved = (n) => ({ data: { locationId: 'loc-1', issueType: 'SPILL', nurseName: 'Nurse ' + n, nurseEmployeeId: '', description: '', clientRef: 'c-ref-000' + n }, savedAt: NOW });

function open({ queue, report }) {
  const sent = [];
  const page = openPage('scan.html', {
    pathname: '/s/ROOM0001',
    store: new Map([[KEY, JSON.stringify(queue)]]),
    fetch: async (url, opts = {}) => {
      if (url.endsWith('/children')) return json(200, []);
      if (url.startsWith('/api/public/location/')) return json(200, { id: 'loc-1', name: 'Ward 1', type: 'ROOM', orgName: 'Test Hospital', orgSlug: 'test', enabledModules: ['hk'] });
      if (url.startsWith('/api/public/ticket-status/')) return json(200, { status: 'OPEN' });
      sent.push(opts.body);
      return report(JSON.parse(opts.body));
    }
  });
  return { ...page, sent, waiting: () => JSON.parse(page.store.get(KEY) || '[]') };
}

test('a saved report stays on the phone while its resend waits for the answer', async () => {
  let answer;
  const page = open({ queue: [saved(1), saved(2)], report: () => new Promise((r) => { answer = r; }) });
  await tick();
  assert.equal(page.sent.length, 2, 'both sent when the page opens');
  // Chrome closed now: what is stored is what the next page open will send.
  assert.deepEqual(page.waiting(), [saved(1), saved(2)], 'nothing leaves the phone before its answer');
  answer(json(200, { success: true }));
});

test('each report leaves the phone on its own answer; the order of the rest is kept', async () => {
  const answers = {};
  const page = open({ queue: [saved(1), saved(2), saved(3), saved(4)],
    report: (body) => new Promise((r) => { answers[body.nurseName] = r; }) });
  await tick();
  answers['Nurse 2'](json(200, { success: true }));
  await tick();
  assert.deepEqual(page.waiting(), [saved(1), saved(3), saved(4)]);
  answers['Nurse 1'](json(200, { success: true, duplicate: true }));
  answers['Nurse 3'](json(503, { error: 'busy' }));
  answers['Nurse 4'](json(404, { error: 'Location not found' })); // a final refusal cannot succeed later
  await tick();
  assert.deepEqual(page.waiting(), [saved(3)], 'a report the server could not take stays, once');
});

test('signal back while a resend still waits: the same report is not sent a second time', async () => {
  const answers = [];
  const page = open({ queue: [saved(1)], report: () => new Promise((r) => { answers.push(r); }) });
  await tick();
  assert.equal(page.sent.length, 1);
  page.fire('online'); // signal dropped and came back while the first send waits on slow 3G
  await tick();
  assert.equal(page.sent.length, 1, 'two copies at the same moment would race on the server');
  answers[0](json(503, { error: 'busy' }));
  await tick();
  page.fire('online'); // answered and kept: the next 'online' sends it again
  await tick();
  assert.equal(page.sent.length, 2);
  answers[1](json(200, { success: true }));
  await tick();
  assert.deepEqual(page.waiting(), []);
});

test('a report older than 24 hours is not sent and leaves the phone (unchanged rule)', async () => {
  const old = { ...saved(1), savedAt: NOW - 86400001 };
  const page = open({ queue: [old, saved(2)], report: () => json(200, { success: true }) });
  await tick();
  assert.equal(page.sent.length, 1);
  assert.deepEqual(page.waiting(), []);
});

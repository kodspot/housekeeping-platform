'use strict';

// W3 (owner 2026-12-30): the supervisor records the cleaning; she is not ticked as one of the
// people who cleaned. Her own staff record is on the floor's "present" list once she marked her
// attendance at the floor's poster, so the cleaning form pinned it ticked "✓ Present".
// Now it is listed (a supervisor who did clean can tick herself) but never ticked by itself.
// Runs the page (public/supervisor-clean.html) in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

function openCleanPage(answer) {
  const Real = globalThis.URLSearchParams;
  globalThis.URLSearchParams = class extends Real { constructor(s) { super(s || 'locationId=room-1&name=Ward%202'); } };
  try {
    return openPage('supervisor-clean.html', { answer });
  } finally {
    globalThis.URLSearchParams = Real;
  }
}

test('the supervisor\'s own record is listed but not ticked; present workers are ticked as before', async () => {
  const p = openCleanPage((req) => {
    if (req.url.startsWith('/attendance/present-workers')) return { body: { workers: [
      { id: 'w-ravi', name: 'Ravi', employeeId: 'E1', type: 'WORKER' },
      { id: 'w-meena', name: 'Meena', employeeId: 'S1', type: 'SUPERVISOR' }
    ] } };
    if (req.url.startsWith('/workers')) return { body: { workers: [{ id: 'w-ravi', name: 'Ravi', employeeId: 'E1' }, { id: 'w-asha', name: 'Asha', employeeId: 'E2' }] } };
    return { body: {} };
  });
  await p.settle();
  p.page.floorId = 'floor-1';
  await p.page.loadWorkers();
  const items = [...p.$('workerList').innerHTML.matchAll(/<label class="worker-item([^"]*)"><input type="checkbox" name="workers" value="([^"]+)"( checked)?/g)]
    .map((m) => [m[2], !!m[3]]);
  assert.deepEqual(items.sort(), [['w-asha', false], ['w-meena', false], ['w-ravi', true]]);
  assert.match(p.$('workerList').innerHTML, /Meena[\s\S]*?Supervisor/, 'her row says she is the supervisor');
});

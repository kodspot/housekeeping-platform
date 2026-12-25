'use strict';

// W1b: the worker list in the supervisor's "Resolve ticket" form asked the server for at
// most 100 workers, so in a hospital with more active workers the rest could not be named
// as the crew. The other worker pickers (cleaning, work shifts) ask for 500.
// (The server itself returns at most 100 until its own limit is raised: PR #140.)
// Runs the page's own script (test/page-script.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage, settle } = require('./page-script');

test('the resolve form asks for as many workers as the other worker pickers (500)', async () => {
  const ticket = {
    id: 't1', title: 'Spill near bed 4', priority: 'HIGH', status: 'IN_PROGRESS', assignedToId: 'me',
    source: 'INTERNAL', location: { name: 'Ward 101' }, createdAt: new Date().toISOString()
  };
  const workers = [{ id: 'w1', name: 'Ravi', isActive: true }, { id: 'w2', name: 'Sita', isActive: true }];
  const { page, el, calls } = loadPage('supervisor-tickets.html', {
    respond: (url) => (url === '/tickets/t1' ? ticket : url.startsWith('/workers?') ? { workers } : {})
  });
  await page.showDetail('t1');
  await settle();
  const asked = calls.find((u) => u.startsWith('/workers?'));
  assert.equal(new URLSearchParams(asked.split('?')[1]).get('limit'), '500');
  assert.equal((el('resolveWorkerList').innerHTML.match(/name="resolveWorkers"/g) || []).length, 2);
});

'use strict';

// Bug T5: on the supervisor's Tickets page, Urgent tickets sorted like Normal ones, below
// High. The page ranks priorities URGENT 0, HIGH 1, NORMAL 2, LOW 3, but read the rank
// with "rank || 2", which turns Urgent's 0 into Normal's 2.
// Runs the page's own script (test/page-script.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage, settle } = require('./page-script');

const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
// Tickets in the pool (Open, nobody holds them); the Urgent one is the oldest.
const POOL = [
  { id: 'a', title: 'Normal spill', priority: 'NORMAL', status: 'OPEN', assignedToId: null, createdAt: minutesAgo(5) },
  { id: 'b', title: 'Low bulb', priority: 'LOW', status: 'OPEN', assignedToId: null, createdAt: minutesAgo(1) },
  { id: 'c', title: 'Urgent blood spill', priority: 'URGENT', status: 'OPEN', assignedToId: null, createdAt: minutesAgo(30) },
  { id: 'd', title: 'High smell', priority: 'HIGH', status: 'OPEN', assignedToId: null, createdAt: minutesAgo(10) }
];

test('the supervisor\'s ticket list shows Urgent first, then High, Normal, Low', async () => {
  const { el } = loadPage('supervisor-tickets.html', {
    respond: (url) => (url.startsWith('/tickets?') ? { tickets: POOL, unassignedCount: POOL.length } : {})
  });
  await settle();
  const titles = [...el('ticketList').innerHTML.matchAll(/class="tk-title">([^<]*)/g)].map((m) => m[1]);
  assert.deepEqual(titles, ['Urgent blood spill', 'High smell', 'Normal spill', 'Low bulb']);
});

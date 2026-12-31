'use strict';

// Bug T10: the "New Ticket" pop-up (with its chime) did not fire for the first ticket when
// the list was empty. Both ticket pages check every few seconds for the newest open ticket
// and pop up when it changes, but only once a newest ticket was known: with no open ticket
// the known one is null, so the first new ticket was only taken as the starting point.
// A failed first check must still not pop up the tickets that were already open.
// Runs the pages' own scripts (test/page-script.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage, settle } = require('./page-script');

const ticket = (id, title, minutesAgo) => ({
  id, title, priority: 'HIGH', status: 'OPEN', assignedToId: null, source: 'INTERNAL',
  location: { name: 'Ward 101' }, createdAt: new Date(Date.now() - minutesAgo * 60000).toISOString()
});

// The open tickets the page can see; the poll check answers like the server's.
function hospital() {
  const state = { open: [], failNextCheck: false };
  const respond = (url) => {
    if (url === '/tickets/poll-check') {
      if (state.failNextCheck) { state.failNextCheck = false; return null; }
      const latest = [...state.open].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return { latestId: latest ? latest.id : null, latestAt: latest ? latest.createdAt : null, counts: {} };
    }
    if (url.startsWith('/tickets?')) return { tickets: state.open, total: state.open.length, stats: {}, unassignedCount: state.open.length };
    return {};
  };
  return { state, respond };
}

for (const file of ['admin-tickets.html', 'supervisor-tickets.html']) {
  test(`${file}: the first ticket after an empty list pops up`, async () => {
    const h = hospital();
    const { page, el, chimes } = loadPage(file, { respond: h.respond });
    await settle(); // the page has noted: no open ticket
    h.state.open = [ticket('t1', 'Blood spill in ICU', 0)];
    await page.pollCheck();
    assert.equal(el('alertTitle').textContent, 'Blood spill in ICU');
    assert.equal(chimes.length, 1);
  });

  test(`${file}: when the first check failed, tickets already open do not pop up`, async () => {
    const h = hospital();
    h.state.open = [ticket('old', 'Old smell', 60)];
    h.state.failNextCheck = true;
    const { page, el, chimes } = loadPage(file, { respond: h.respond });
    await settle(); // the page's first check failed
    await page.pollCheck(); // this answer is only the starting point
    assert.equal(chimes.length, 0);
    h.state.open.push(ticket('t2', 'Broken tap', 0));
    await page.pollCheck();
    assert.equal(el('alertTitle').textContent, 'Broken tap');
    assert.equal(chimes.length, 1);
  });
}

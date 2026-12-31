'use strict';

// Bug A26: the admin attendance daily table showed First In, Last Out and Time (when marked) in
// the computer's own time zone. On a computer not set to India time they disagreed with the edit
// box, which shows India time since bug A13. This test runs the page on a New York clock.
process.env.TZ = 'America/New_York';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const ist = (s) => new Date(`${s}+05:30`).toISOString();
// What the browser shows for an India time, in the same short form the table uses.
const shown = (iso, timeZone) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone });

const RECORD = {
  attendanceId: '5a1d0c2e-0000-4000-8000-0000000000c1', status: 'PRESENT', shift: 'GENERAL', source: 'supervisor',
  worker: { id: '5a1d0c2e-0000-4000-8000-0000000000a1', name: 'Asha', employeeId: 'E1', type: 'WORKER' },
  markedBy: { name: 'Sup' },
  firstIn: ist('2026-12-24T09:00:00'), lastOut: ist('2026-12-24T17:45:00'), createdAt: ist('2026-12-24T09:05:00'),
  totalWorkMins: 525
};

test('the daily table shows First In, Last Out and Time in India time on a New York computer (A26)', async () => {
  assert.equal(new Date(RECORD.firstIn).getHours(), 22, 'the test clock is really New York');
  const p = openPage('admin-attendance.html', {
    answer: (req) => {
      if (req.url.startsWith('/attendance?date=')) return { body: { records: [RECORD] } };
      if (req.url === '/shift-config') return { body: [{ shift: 'GENERAL', startHour: 9, startMin: 0, endHour: 18, endMin: 0 }] };
      return { body: {} };
    }
  });
  p.page.document.querySelector = () => ({ innerHTML: '' }); // the daily table's header row
  await p.settle();
  p.$('dailyDate').value = '2026-12-24';
  await p.page.loadDaily();
  const cells = [...p.$('dailyBody').innerHTML.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((m) => m[1]);
  for (const iso of [RECORD.firstIn, RECORD.lastOut, RECORD.createdAt]) {
    assert.ok(cells.includes(shown(iso, 'Asia/Kolkata')), `India time ${shown(iso, 'Asia/Kolkata')} in ${JSON.stringify(cells)}`);
    assert.ok(!cells.includes(shown(iso)), `not the New York time ${shown(iso)}`);
  }
});

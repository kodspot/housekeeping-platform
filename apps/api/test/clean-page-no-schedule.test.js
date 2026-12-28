'use strict';

// Bug C9 (page part): the cleaning screen asks for the room's schedule with ?optional=1, so a
// room without one answers 200 null instead of a 404 every phone logs as an error. A null
// answer (and the old 404, from a server not yet updated) leaves every round to choose from (the page's default list).
// Runs the page (public/supervisor-clean.html) in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

function openCleanPage(schedule) {
  const Real = globalThis.URLSearchParams;
  globalThis.URLSearchParams = class extends Real { constructor(s) { super(s || 'locationId=room-1&name=Ward%202'); } };
  try {
    return openPage('supervisor-clean.html', {
      answer: (req) => (req.url.startsWith('/locations/room-1/schedule') ? schedule : null)
    });
  } finally {
    globalThis.URLSearchParams = Real;
  }
}

for (const [name, schedule, rounds] of [
  ['no schedule (200 null)', { body: null }, null],
  ['no schedule from an older server (404)', { status: 404, body: { error: 'No schedule found for this location' } }, null],
  ['a schedule', { body: { frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] } }, ['MORNING', 'EVENING']]
]) {
  test(`the cleaning screen asks for the schedule with ?optional=1: ${name} (C9)`, async () => {
    const p = openCleanPage(schedule);
    await p.settle();
    const asked = p.requests.filter((r) => r.url.startsWith('/locations/room-1/schedule')).map((r) => r.url);
    assert.deepEqual(asked, ['/locations/room-1/schedule?optional=1']);
    assert.deepEqual(p.page._roomShifts, rounds, 'null: every round can be chosen (the page\'s own default list)');
  });
}

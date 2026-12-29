'use strict';

// Supervisor attendance page (supervisor-attendance.html), run in node with test/page-sandbox.js.
// Server answers not given by a test are a network failure (null), which the page handles.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, readPage } = require('./page-sandbox');

const supervisorPage = (answers = {}) => openPage('supervisor-attendance.html', { answer: (req) => answers[req.url] || null });

// A19: "Select Your Floor" listed deactivated floors, and picking one ended in "Location not
// found" (POST /duty-roster takes active locations only). The list is GET /locations?tree=true,
// which returns every building with all its floors, deactivated ones included (locations.js).
test('the floor picker lists only active floors (A19)', async () => {
  const tree = [
    { id: 'b1', name: 'Main Block', isActive: true, parentId: null, children: [
      { id: 'f1', name: 'Ward Floor', isActive: true, children: [{ id: 'r1', name: 'Room 1', isActive: true }] },
      { id: 'f2', name: 'Closed Floor', isActive: false, children: [] }
    ] },
    { id: 'b2', name: 'Old Block', isActive: false, parentId: null, children: [{ id: 'f3', name: 'Old Floor', isActive: false, children: [] }] },
    { id: 'b3', name: 'Annexe', isActive: true, parentId: null, children: [] }
  ];
  const p = supervisorPage({ '/locations?tree=true': { body: tree } });
  await p.settle();
  const list = p.$('locationList').innerHTML;
  const choices = [...list.matchAll(/selectLocation\(this,'([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(choices, ['f1', 'b3'], 'an active floor, and a building without floors as before');
  assert.doesNotMatch(list, /Old Block/);
});

// A11: tapping a half-day (1st/2nd Half) or leave-type (Regular/Paid) button changed only its
// hidden radio. The "chosen" colour was set once, when the list was drawn, so a tap showed
// nothing; after tapping Leave, Regular (what Save sends) did not look chosen either. The
// status buttons above them work because each radio sits right before its label and the
// page's CSS colours "input:checked + label", which follows every tap. Node cannot draw CSS,
// so this checks that the sub-option buttons are built that same way.
test('half-day and leave-type buttons show the tapped choice (A11)', async () => {
  const W = 'cccccccc-0000-4000-8000-000000000001';
  const p = supervisorPage();
  await p.settle();
  p.page.workers = [{ worker: { id: W, name: 'Asha', employeeId: 'E1' }, status: null }];
  p.page.renderWorkers();
  const html = p.$('workerList').innerHTML;
  const css = readPage('supervisor-attendance.html').match(/<style>([\s\S]*?)<\/style>/)[1];
  for (const [box, cls, colour] of [['halfSub_', 'att-half-sub', '#3b82f6'], ['leaveSub_', 'att-leave-sub', '#f59e0b']]) {
    const part = html.slice(html.indexOf(`id="${box}${W}"`)).split('</div>')[0];
    const pairs = [...part.matchAll(/<input type="radio"[^>]*\sid="([^"]+)"[^>]*>(<label[^>]*>)/g)];
    assert.equal(pairs.length, 2, `${cls}: two buttons, each a radio right before its label`);
    for (const [, id, label] of pairs) assert.ok(label.includes(`for="${id}"`), `${cls}: the label belongs to radio ${id}`);
    assert.match(css, new RegExp(`\\.${cls} input:checked \\+ label\\{[^}]*background:${colour}`), `${cls}: the tapped one is coloured`);
  }
});

// A12 (supervisor part): the date box started on the phone's own calendar date, so a phone set
// to another time zone opened attendance on the wrong day: yesterday just after midnight on a
// phone set to UTC, tomorrow late in the evening east of India (the server refuses future
// dates). Attendance days are India dates. Clock pinned; the phone's zone set through TZ.
for (const [zone, utcNow, indiaDay] of [
  ['UTC', '2026-09-16T18:40:00Z', '2026-09-17'], // 00:10 in India; the phone still says 16 Sep
  ['Asia/Tokyo', '2026-09-17T18:20:00Z', '2026-09-17'], // 23:50 in India; the phone says 18 Sep
  ['Asia/Kolkata', '2026-09-16T18:40:00Z', '2026-09-17'] // a phone set to India, as before
]) {
  test(`attendance opens on the India date on a phone set to ${zone} (A12)`, async (t) => {
    const realTZ = process.env.TZ;
    process.env.TZ = zone;
    t.after(() => { if (realTZ === undefined) delete process.env.TZ; else process.env.TZ = realTZ; });
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(utcNow) });
    const p = supervisorPage();
    await p.settle();
    assert.equal(p.$('dateSelect').value, indiaDay);
  });
}

// Owner review 29 Dec 2026, issue 11 (BUGS.md Q11): the "Employee Work Shift" box on each worker's
// card was white on the dark screen (background:#fff), 220px wide with very small text, so the
// shift's name was cut off; and its empty choice said "Unassigned", which it never saved: the
// page sends the work shift chosen at its top for that worker. The box follows the theme, is full
// width and easy to tap, and the empty choice says what it does. What is saved is unchanged.
test('the Employee Work Shift box follows the theme, shows the whole name and names its empty choice truthfully', async () => {
  const W = 'cccccccc-0000-4000-8000-000000000002';
  const p = supervisorPage();
  await p.settle();
  p.page.workShifts = [
    { id: 'ws-day', name: 'General Day Shift', startHour: 9, startMin: 0, endHour: 17, endMin: 0, isDefault: true },
    { id: 'ws-night', name: 'Night Shift', startHour: 21, startMin: 0, endHour: 6, endMin: 0 }
  ];
  p.page.selectedTopWorkShiftId = 'ws-night';
  p.page.workers = [{ worker: { id: W, name: 'Asha', employeeId: 'E1', workShiftId: 'ws-day' }, status: null }];
  p.page.renderWorkers();
  const html = p.$('workerList').innerHTML;
  const box = html.match(new RegExp(`<select id="workShift_${W}"[^>]*>`))[0];
  assert.match(box, /class="att-ws-select"/);
  assert.doesNotMatch(box, /#fff|max-width|font-size/, 'no fixed white, width limit or tiny text on the box itself');
  const css = readPage('supervisor-attendance.html').match(/<style>([\s\S]*?)<\/style>/)[1];
  const rule = css.match(/\.att-ws-select\{([^}]*)\}/)[1];
  assert.match(rule, /background:var\(--surface\)/);
  assert.match(rule, /color:var\(--text\)/);
  assert.match(rule, /width:100%/);
  assert.match(rule, /min-height:4[0-9]px/, 'tall enough to tap');
  assert.ok(parseFloat(rule.match(/font-size:([\d.]+)rem/)[1]) >= 0.85, 'readable text');
  // The worker's own shift is chosen; the empty choice is the page's work shift, by its name.
  assert.match(html, /<option value="ws-day" selected>General Day Shift \(9 AM–5 PM\) · default<\/option>/, 'short hours, so the line fits the box');
  assert.match(html, /<option value="ws-night">Night Shift \(9 PM–6 AM\)<\/option>/);
  assert.match(html, /<option value="">Same as this page: Night Shift<\/option>/);
  assert.doesNotMatch(html, /Unassigned/);
});

test('with no work shift chosen at the top of the page, the empty choice is the hospital\'s default', async () => {
  const p = supervisorPage();
  await p.settle();
  p.page.workShifts = [{ id: 'ws-day', name: 'Day', startHour: 9, startMin: 0, endHour: 17, endMin: 0, isDefault: true }];
  p.page.selectedTopWorkShiftId = '';
  assert.match(p.page.renderPerWorkerWorkShiftOptions(''), /<option value="">Worker's own or the hospital's default<\/option>/);
});

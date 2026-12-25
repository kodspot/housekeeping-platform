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

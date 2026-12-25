'use strict';

// Supervisor attendance page (supervisor-attendance.html), run in node with test/page-sandbox.js.
// Server answers not given by a test are a network failure (null), which the page handles.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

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

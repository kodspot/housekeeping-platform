'use strict';

// The admin Attendance screen turns attendance warning codes ("CODE:detail:detail") into
// readable labels (admin-attendance.html, fraudFlagLabel). Bug A21: the worker-QR code
// OUT_OF_WORK_SHIFT_WINDOW was shown raw. Older rows still hold the older codes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin-attendance.html'), 'utf8');
const source = page.match(/^function fraudFlagLabel\(flag\) \{[\s\S]*?^\}/m);

test('every warning code the server writes, and the older ones, gets a readable label', () => {
  assert.ok(source, 'fraudFlagLabel is in admin-attendance.html');
  const label = new Function(`${source[0]}\nreturn fraudFlagLabel;`)();
  assert.equal(label('OUT_OF_WORK_SHIFT_WINDOW:Day shift:23h'), '⚠ Marked outside work-shift hours (Day shift, 23h)');
  assert.equal(label('OUT_OF_WORK_SHIFT_WINDOW:Ward A: nights:2h'), '⚠ Marked outside work-shift hours (Ward A: nights, 2h)');
  assert.equal(label('DUPLICATE_PHOTO:Asha'), '⚠ Duplicate Photo');
  assert.equal(label('DUPLICATE_PHOTO:Asha:2026-12-20'), '⚠ Duplicate Photo');
  assert.equal(label('OUT_OF_SHIFT_WINDOW:MORNING:5h'), '⚠ Off-hours'); // before 27 Apr 2026
  assert.equal(label('SOME_NEW_CODE:x'), '⚠ Some new code');
});

test('the label is escaped where the page shows it (it carries a work shift\'s name)', () => {
  assert.match(page, /esc\(fraudFlagLabel\(flag\)\)/);
});

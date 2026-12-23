'use strict';

// The hospital wall must hold for every API path that takes an id. The two wall tests try a
// hand-kept list of paths; this test fails when the app has an id path that is in neither
// list and not explained below, so a new path cannot be added without a wall test.
// (Found 2026-12-24: two paths had been added without one.)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const norm = (method, p) => method + ' ' + p.split('?')[0].replace(/:[A-Za-z.]+/g, ':id');

// Paths with a ":something" that need no wall test, and why.
const EXEMPT = [
  [/^[A-Z]+ \/api\/superadmin\//, 'super admin only; test/integration/superadmin-only.int.test.js refuses hospital users on every one'],
  [/^[A-Z]+ \/api\/public\//, 'open to visitors by design: reached with a QR code or a ticket/review link, no login'],
  [/^GET \/api\/org\/:id$/, 'the hospital\'s public name and logo for its sign-in page, by its address'],
  [/^(GET|PUT) \/api\/settings\/:id(\/history)?$/, ':key is a setting\'s name, not a record id; the hospital comes from the login']
];

test('every API path that takes an id has a hospital-wall test or a stated reason', () => {
  const appPaths = [...new Set(read('routes.snapshot.txt').split(/\r?\n/)
    .filter((l) => /^[A-Z]+ \/api\/.*:/.test(l)).map((l) => norm(...l.split(' '))))];
  const tried = new Set();
  for (const f of ['integration/hospital-wall.int.test.js', 'integration/hospital-wall-references.int.test.js']) {
    for (const m of read(f).matchAll(/\['(GET|POST|PUT|PATCH|DELETE)', '([^']+)'/g)) tried.add(norm(m[1], m[2]));
  }
  const missing = appPaths.filter((p) => !tried.has(p) && !EXEMPT.some(([re]) => re.test(p)));
  assert.ok(appPaths.length > 50, 'found the app\'s id paths');
  assert.deepEqual(missing, [], 'add these paths to test/integration/hospital-wall.int.test.js (another hospital must be refused)');
});

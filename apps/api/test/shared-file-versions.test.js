'use strict';

// Phones keep shared files (js/css) by their address, including "?v=N". When a shared file
// changes, every page must ask for the new number (CLAUDE.md rule 6); a page left behind keeps
// running the old file on some phones. Found 2026-12-24: the Tickets page still asked for
// outbox.js?v=1 while the other four pages were on v=5.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'public');

test('every page asks for the same version of each shared file', () => {
  const versions = new Map(); // file -> Map(version -> [pages])
  for (const page of fs.readdirSync(dir).filter((f) => f.endsWith('.html'))) {
    for (const m of fs.readFileSync(path.join(dir, page), 'utf8').matchAll(/(?:src|href)="(\/(?:js|css)\/[\w.-]+\.(?:js|css))(?:\?v=(\d+))?"/g)) {
      if (!versions.has(m[1])) versions.set(m[1], new Map());
      const v = m[2] || '(none)';
      versions.get(m[1]).set(v, [...(versions.get(m[1]).get(v) || []), page]);
    }
  }
  assert.ok(versions.size >= 5, 'found the shared files');
  const outOfStep = [...versions].filter(([, byVersion]) => byVersion.size > 1)
    .map(([file, byVersion]) => `${file}: ` + [...byVersion].map(([v, pages]) => `v=${v} on ${pages.length > 3 ? pages.length + ' pages' : pages.join(', ')}`).join('; '));
  assert.deepEqual(outOfStep, []);
});

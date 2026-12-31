'use strict';

// Bug U1: the profile circle and the role badge used var(--accent), which was never defined, so
// they showed white text on a near-white background. This check (IMPROVEMENTS U5) fails when a
// page or the shared CSS uses a CSS variable that nothing defines and that has no fallback.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.join(__dirname, '..', 'public');
const files = [
  ...fs.readdirSync(path.join(pub, 'css')).filter((f) => f.endsWith('.css')).map((f) => path.join(pub, 'css', f)),
  ...fs.readdirSync(pub).filter((f) => f.endsWith('.html')).map((f) => path.join(pub, f)),
  ...fs.readdirSync(path.join(pub, 'js')).filter((f) => f.endsWith('.js')).map((f) => path.join(pub, 'js', f)),
];

test('every CSS variable that is used without a fallback is defined somewhere', () => {
  const defined = new Set();
  const used = new Map(); // name -> files
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1]);
    for (const m of text.matchAll(/setProperty\(\s*['"](--[\w-]+)['"]/g)) defined.add(m[1]); // set from script
    for (const m of text.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)) { // no fallback given
      if (!used.has(m[1])) used.set(m[1], new Set());
      used.get(m[1]).add(path.basename(file));
    }
  }
  const missing = [...used].filter(([name]) => !defined.has(name)).map(([name, where]) => `${name} (used in ${[...where].join(', ')})`);
  assert.deepEqual(missing, []);
});

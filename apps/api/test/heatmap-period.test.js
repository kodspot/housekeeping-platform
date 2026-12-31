'use strict';

// Bug R10 (second half): on the Analytics page "This Year" (and any custom period over 90 days)
// showed "Could not load heatmap": the room heatmap allows at most 90 days (analytics.js) and the
// page asked for the whole period. The page now asks for the last 90 days of the period and says
// so. Runs the page's own helper (public/admin-analytics.html) in node.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin-analytics.html'), 'utf8');
function fn(name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' exists in the page');
  let depth = 0; let i = html.indexOf('{', start);
  for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
  return html.slice(start, i + 1);
}
const ctx = {};
vm.createContext(ctx);
vm.runInContext(fn('heatmapRange'), ctx);
const range = (from, to) => JSON.parse(JSON.stringify(ctx.heatmapRange(from, to)));

test('a period of up to 90 days is asked for as it is', () => {
  assert.deepEqual(range('2026-12-01', '2026-12-25'), { from: '2026-12-01', to: '2026-12-25', clipped: false });
  assert.deepEqual(range('2026-09-27', '2026-12-25'), { from: '2026-09-27', to: '2026-12-25', clipped: false }); // 90 days
});

test('"This Year" asks for the last 90 days of the period and says it was clipped', () => {
  assert.deepEqual(range('2026-01-01', '2026-12-25'), { from: '2026-09-27', to: '2026-12-25', clipped: true });
});

test('a period crossing a month end and a leap day is counted in whole days', () => {
  assert.deepEqual(range('2027-12-01', '2028-03-31'), { from: '2028-01-02', to: '2028-03-31', clipped: true });
});

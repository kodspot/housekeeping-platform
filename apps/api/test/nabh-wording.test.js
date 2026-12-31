'use strict';

// BUGS.md R13: the NABH report called a score "Excellent — exceeds NABH expectations" (90%+)
// and "Good — within NABH benchmarks" (75%+). No NABH document gives those thresholds, so
// the words read like an official grading the product cannot back. The report states the
// figure plainly instead.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the NABH report and screen do not claim an NABH benchmark for the score', () => {
  for (const f of ['src/routes/nabh.js', 'public/admin-nabh.html']) {
    const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.doesNotMatch(text, /NABH (expectations|benchmarks?)/i, f);
    assert.match(text, /90% or more of the rounds in use done/, f + ': states the figure plainly');
  }
});

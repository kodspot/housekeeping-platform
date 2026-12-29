'use strict';

// Owner review 29 Dec 2026 (BUGS.md Q14): the browser's own pop-ups (confirm, alert, prompt) stop
// the whole page until answered, look unlike the app, and an installed app can suppress them.
// Pages ask with the app's own dialog (App.confirmDialog / App.promptDialog) and show errors on
// the page. Five were left: two on the admin's holidays, two on work shifts, one on the guest's
// review page.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');
const files = [...fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.html')), ...fs.readdirSync(path.join(PUBLIC, 'js')).filter((f) => f.endsWith('.js')).map((f) => 'js/' + f)];

test('no page uses the browser\'s own confirm, alert or prompt', () => {
  const found = [];
  for (const file of files) {
    fs.readFileSync(path.join(PUBLIC, file), 'utf8').split('\n').forEach((line, i) => {
      // A bare call: not a method (x.confirm), not part of a longer name (confirmDialog, isConfirm).
      if (/(^|[^.\w])(confirm|alert|prompt)\s*\(/.test(line) && !/^\s*(\/\/|\*|function )/.test(line)) found.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
});

'use strict';

// The PDFs use the built-in Helvetica font, which only has the Western (WinAnsi) characters.
// Anything else prints as rubbish: BUGS.md R15, "Floor 1 → Room 01" came out as "Floor 1 !' Room 01".
// No text the PDF code writes itself may contain a character the font lacks.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Latin-1 plus the WinAnsi extras (dashes, curly quotes, bullet, euro, ellipsis...).
const WIN_ANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const drawable = (ch) => ch.charCodeAt(0) <= 0xff || WIN_ANSI_EXTRA.includes(ch);

for (const file of ['reports.js', 'nabh.js', 'employee360.js']) {
  test(`${file}: PDF text uses only characters the font can draw`, () => {
    const lines = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', file), 'utf8').split(/\r?\n/);
    const bad = [];
    lines.forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, ''); // comments are not printed
      for (const m of code.matchAll(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g)) {
        const chars = [...m[0]].filter((ch) => !drawable(ch));
        if (chars.length) bad.push(`${file}:${i + 1} ${[...new Set(chars)].join(' ')}`);
      }
    });
    assert.deepEqual(bad, []);
  });
}

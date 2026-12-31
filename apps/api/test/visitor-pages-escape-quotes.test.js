'use strict';

// The visitor pages that do not load app.js (attendance, scan, review, org-home, module-home) each
// have their own esc(). Like App.esc (bug S1), it must escape " as well: these pages put names
// inside attributes, e.g. the QR attendance worker list's data-wname="…", where a bare " ends the
// attribute (a worker called Ravi "Raju" came back as "Ravi ").

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// As in a browser: a text node reads back from innerHTML with only &, < and > escaped.
const document = {
  createElement: () => ({
    innerHTML: '',
    set textContent(v) { this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  })
};

function pageEsc(file) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const start = html.indexOf('function esc(s)');
  assert.ok(start >= 0, file + ' has its own esc()');
  let depth = 0, end = html.indexOf('{', start);
  for (let i = end; i < html.length; i++) {
    if (html[i] === '{') depth++;
    if (html[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  return new Function('document', html.slice(start, end) + '\nreturn esc;')(document);
}

for (const file of ['attendance.html', 'scan.html', 'review.html', 'org-home.html', 'module-home.html']) {
  test(`${file}: esc() escapes " so a name stays inside its attribute`, () => {
    const esc = pageEsc(file);
    assert.equal(esc('Ravi "Raju" <b>&'), 'Ravi &quot;Raju&quot; &lt;b&gt;&amp;');
    assert.equal(esc('Plain name'), 'Plain name', 'ordinary text unchanged');
  });
}

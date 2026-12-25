'use strict';

// Bug N4 (page part): after 06:00 the cleaning screen offered no Night round, so last night's
// round could not be sent at all, even late with a reason. A round over midnight that ended this
// morning is now offered as an extra choice at the end of the list (the default choice is as
// before); choosing it asks for the reason, as for any round outside its time.
// Runs the page's own round functions (public/supervisor-clean.html) in node.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'supervisor-clean.html'), 'utf8');
function fn(name) { // the source of one top-level function of the page
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' exists in the page');
  let depth = 0; let i = html.indexOf('{', start);
  for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
  return html.slice(start, i + 1);
}

function page(hour, minute) {
  const at = new Date(2026, 8, 17, hour, minute); // the phone's own clock (local time, as the page reads it)
  class PhoneDate extends Date { constructor(...a) { if (a.length) super(...a); else super(at.getTime()); } }
  const ctx = { Date: PhoneDate, _shiftConfigs: {
    NIGHT: { startHour: 20, startMin: 0, endHour: 6, endMin: 0 },
    MORNING: { startHour: 8, startMin: 0, endHour: 14, endMin: 0 } } };
  vm.createContext(ctx);
  vm.runInContext(['timeInMinutes', 'hasShiftStarted', 'isEndedNightRound', 'roundChoices'].map(fn).join('\n'), ctx);
  return ctx;
}

test('at 07:00 last night\'s round is offered after the usual choices', () => {
  const p = page(7, 0);
  const choices = [...p.roundChoices(['MORNING', 'NIGHT'])]; // arrays made in the page's context compare by value
  assert.deepEqual(choices, ['GENERAL', 'NIGHT'], 'General first, as before; Night added at the end');
});

test('at 22:00 tonight\'s Night round is a normal choice (unchanged)', () => {
  const p = page(22, 0);
  assert.deepEqual([...p.roundChoices(['MORNING', 'NIGHT'])], ['MORNING', 'NIGHT']);
});

test('at 09:00 the started Morning round comes first; the ended night is still offered', () => {
  const p = page(9, 0);
  assert.deepEqual([...p.roundChoices(['MORNING', 'NIGHT'])], ['MORNING', 'NIGHT']);
});

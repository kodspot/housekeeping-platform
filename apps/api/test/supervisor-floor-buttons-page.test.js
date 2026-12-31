'use strict';

// Supervisor Attendance (owner 31 Dec 2026): each floor she opened that day is a button; a floor
// with nobody on its list yet shows nobody (the people of the floor she came from stayed on the
// screen under "0 workers"); an answer that comes late, when she is on another floor, is not
// drawn there. Break buttons follow the work shift each person works that day.
// Run in node with test/page-sandbox.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const A = 'aaaaaaaa-0000-4000-8000-00000000000a', R = 'aaaaaaaa-0000-4000-8000-00000000000b';
const member = (id, name) => ({ workerId: id, worker: { id, name, employeeId: 'E', isActive: true } });
const roster = (n, workers, building = 'Main') => ({ id: 'r' + n, locationId: 'l' + n, shift: 'GENERAL', location: { id: 'l' + n, name: 'Floor ' + n, parent: { id: building, name: building } }, workers });
const saved = (id, name) => ({ worker: { id, name, employeeId: 'E' }, status: 'PRESENT', note: null, photoUrl: null });

async function open({ mode = 'advanced', rosters = [], lists = {}, shifts = [], breaks = {} } = {}) {
  const p = openPage('supervisor-attendance.html', {
    answer: ({ url }) => {
      if (url.startsWith('/duty-roster/mine-all')) return { body: { rosters } };
      if (url.startsWith('/duty-roster/suggested-workers')) return { body: { allWorkers: [], suggested: [] } };
      if (url.startsWith('/attendance/work-shifts')) return { body: { shifts, defaultWorkShiftId: null } };
      if (url.startsWith('/time-punch/break-status')) return { body: { workers: breaks, breakConfig: [], breaksPaid: false } };
      const m = /^\/attendance\?.*rosterId=(\w+)/.exec(url);
      if (m) return { body: { records: lists[m[1]] || [], summary: { present: (lists[m[1]] || []).length } } };
      return null;
    }
  });
  p.page.App.confirmDialog = async () => true;
  p.page.App.getAttendanceMode = async () => mode;
  await p.settle();
  p.page.advancedMode = mode !== 'basic';
  p.page.semiMode = mode === 'semi';
  if (rosters.length) await p.page.loadAttendance(); // as opened in this mode
  return p;
}
const buttons = (p) => [...p.$('floorBar').innerHTML.matchAll(/aria-pressed="(\w+)"[^>]*>([^<]+)<small>([^<]+)</g)].map((m) => [m[2], m[3], m[1]]);

test('each floor of the day is a button with its number of people; the open one is pressed', async () => {
  const p = await open({ rosters: [roster(1, [member(A, 'Asha')]), roster(2, [member(A, 'Asha'), member(R, 'Ravi')])], lists: { r1: [saved(A, 'Asha')], r2: [saved(A, 'Asha'), saved(R, 'Ravi')] } });
  assert.deepEqual(buttons(p), [['Floor 1', '1 person', 'false'], ['Floor 2', '2 people', 'true']]);
  await p.page.openMyFloor('r1');
  assert.deepEqual(buttons(p), [['Floor 1', '1 person', 'true'], ['Floor 2', '2 people', 'false']]);
  assert.match(p.$('workerList').innerHTML, /Asha/);
  assert.doesNotMatch(p.$('workerList').innerHTML, /Ravi/);
});

test('two buildings with a "Floor 1": the buttons say which building; names are escaped', async () => {
  const other = { ...roster(1, [], 'East <b>'), id: 'r9', locationId: 'l9' };
  const p = await open({ rosters: [other, roster(1, [member(A, 'Asha')])], lists: { r1: [saved(A, 'Asha')] } });
  assert.deepEqual(buttons(p).map((b) => b[0]), ['East &lt;b&gt; Floor 1', 'Main Floor 1']);
});

test('a floor with nobody on its list shows nobody of the floor before, and a button to add people', async () => {
  const p = await open({ rosters: [roster(2, []), roster(1, [member(A, 'Asha')])], lists: { r1: [saved(A, 'Asha')] } });
  assert.match(p.$('workerList').innerHTML, /Asha/);
  assert.equal(p.$('statPresent').textContent, 1);
  await p.page.openMyFloor('r2');
  assert.doesNotMatch(p.$('workerList').innerHTML, /Asha/);
  assert.match(p.$('workerList').innerHTML, /Add people/);
  assert.equal(p.$('statPresent').textContent, 0);
  assert.equal(p.$('submitBar').style.display, 'none');
  assert.match(p.$('rosterMeta').textContent, /^0 workers/);
});

test('a slow answer for the floor she left is not drawn on the floor she is on', async () => {
  const p = await open({ rosters: [roster(2, []), roster(1, [member(A, 'Asha')])], lists: { r1: [saved(A, 'Asha')] } });
  const real = p.page.App.supFetch;
  let release;
  p.page.App.supFetch = async (url, o) => { if (/^\/attendance\?.*rosterId=r1/.test(url)) await new Promise((r) => { release = r; }); return real(url, o); };
  const slow = p.page.loadAttendance();
  await p.settle();
  await p.page.openMyFloor('r2');
  release();
  await slow;
  assert.doesNotMatch(p.$('workerList').innerHTML, /Asha/);
  assert.match(p.$('rosterMeta').textContent, /^0 workers/);
});

const LUNCH = { name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 };
const shift = (id, breaks, more = {}) => ({ id, name: id, startHour: 8, startMin: 0, endHour: 10, endMin: 0, breaks, autoDeductBreaks: true, ...more });
const names = (list) => Array.from(list, (t) => t.name);

test('break buttons: those of the work shift each person works that day; none where it has none', async () => {
  const p = await open({ shifts: [shift('short', []), shift('long', [LUNCH])] });
  assert.deepEqual(names(p.page.getBreakTypes(A, 'short')), []);
  assert.deepEqual(names(p.page.getBreakTypes(A, 'long')), ['Lunch']);
});

test('a break that is running can be ended also where the work shift has no breaks', async () => {
  const running = { [A]: [{ name: 'Tea Break', startTime: new Date().toISOString(), active: true, durationMins: null }] };
  const p = await open({ rosters: [roster(1, [member(A, 'Asha'), member(R, 'Ravi')])], lists: { r1: [saved(A, 'Asha'), saved(R, 'Ravi')] }, shifts: [shift('short', [])], breaks: running });
  p.page.renderWorkers();
  const html = p.$('workerList').innerHTML;
  assert.equal((html.match(/class="break-toggle active/g) || []).length, 1);
  assert.equal((html.match(/class="break-toggle idle/g) || []).length, 0);
});

test('Semi: a work shift whose breaks are part of the paid day has no buttons, another one has; Advanced shows both', async () => {
  const shifts = [shift('paid', [LUNCH], { autoDeductBreaks: false }), shift('unpaid', [LUNCH])];
  const semi = await open({ mode: 'semi', shifts }), adv = await open({ shifts });
  assert.deepEqual([names(semi.page.getBreakTypes(A, 'paid')), names(semi.page.getBreakTypes(A, 'unpaid'))], [[], ['Lunch']]);
  assert.deepEqual(names(adv.page.getBreakTypes(A, 'paid')), ['Lunch']);
});

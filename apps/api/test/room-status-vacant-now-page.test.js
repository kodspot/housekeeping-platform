'use strict';

// Owner review 29 Dec 2026, issue 4 (BUGS.md Q5): the dashboard said "1 room vacant now", but on
// the Room Status board that room looked like any other partly cleaned room, and the colours were
// not explained. A room that is empty now carries a "Vacant now" mark beside its unchanged
// cleaning colour, and the line above the board is a colour key.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./page-script');

const room = (name, status, extra) => ({ id: name, name, type: 'ROOM', parentName: 'Ground Floor', status, requiredShifts: ['MORNING'], dueShifts: ['MORNING'], completedShifts: [], lastCleanedAt: null, ...extra });

async function board(rooms) {
  const { page, el } = loadPage('admin-dashboard.html');
  page.App.apiFetchJson = async () => rooms;
  page.App.fmtWhen = (s) => 'WHEN(' + s + ')';
  await page.loadRoomStatus();
  return { grid: el('roomGrid').innerHTML, key: el('statusSummary').innerHTML };
}
const card = (grid, name) => grid.split('<div class="rs-card').find((c) => c.includes('>' + name + '<'));

test('a room that is empty now is marked "Vacant now" and keeps its cleaning colour', async () => {
  const { grid, key } = await board([
    room('Casualty', 'PARTIAL', { vacantShifts: ['EVENING'], vacantNow: true, vacantSince: '2026-12-29T09:37:00.000Z' }),
    room('Ward 1', 'PARTIAL', { vacantShifts: [], vacantNow: false, vacantSince: null }),
    room('ICU', 'VACANT', { requiredShifts: [], vacantShifts: ['MORNING'], vacantNow: true, vacantSince: '2026-12-28T03:00:00.000Z' })
  ]);
  assert.match(card(grid, 'Casualty'), /rs-partial/, 'the cleaning colour is unchanged');
  assert.match(card(grid, 'Casualty'), /Vacant now/);
  assert.match(card(grid, 'Casualty'), /WHEN\(2026-12-29T09:37:00\.000Z\)/, 'since when, on hover');
  assert.doesNotMatch(card(grid, 'Ward 1'), /Vacant now/);
  assert.match(card(grid, 'ICU'), /rs-vacant/);
  assert.match(card(grid, 'ICU'), /Vacant now/);
  assert.match(key.replace(/<[^>]+>/g, ' '), /Vacant now\s+2/, 'the key counts them');
});

test('the line above the board is a colour key: the cards\' own dot colours, each with its meaning', async () => {
  const { key } = await board([room('A', 'CLEANED'), room('B', 'PARTIAL'), room('C', 'NOT_CLEANED'), room('D', 'UPCOMING'), room('E', 'VACANT'), room('F', 'NO_SCHEDULE')]);
  for (const [colour, label] of [['#16a34a', 'Cleaned'], ['#f59e0b', 'Partial'], ['#ef4444', 'Pending'], ['#3b82f6', 'Upcoming'], ['#8b5cf6', 'Vacant'], ['#cbd5e1', 'No schedule']]) {
    assert.match(key, new RegExp(`title="[^"]+"[^>]*><i style="background:${colour}"></i><b>1</b> ${label}`), label);
  }
});

test('a hospital without vacant rooms sees no vacant mark', async () => {
  const { grid, key } = await board([room('A', 'CLEANED'), room('B', 'NOT_CLEANED')]);
  assert.doesNotMatch(grid + key, /Vacant/);
});

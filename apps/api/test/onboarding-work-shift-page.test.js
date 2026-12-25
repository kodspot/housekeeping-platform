'use strict';

// BUGS.md G5: with floor check-in on, the day-1 checklist asks for a work shift (supervisors
// mark their own attendance before the first floor check-in, and that needs one).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./page-script');

async function checklist(answer) {
  const { page, el } = loadPage('admin-dashboard.html');
  page.App.apiFetchJson = async () => answer;
  page.App.orgPath = (p) => '/demo/hk/' + p;
  await page.loadOnboarding();
  return { card: el('onboardingCard'), html: el('onboardingList').innerHTML };
}

const base = { rooms: 3, scheduledRooms: 3, workers: 1, supervisors: 1, firstCleaning: false, floorPostersNeeded: true, floorCheckedIn: false };

test('floor check-in on and no work shift: an "Add a work shift" step links to the Work Shifts page', async () => {
  const { html } = await checklist({ ...base, workShiftNeeded: true, workShifts: 0 });
  assert.match(html, /href="\/demo\/hk\/admin-work-shifts"[^>]*>[^]*?work shift/i);
  assert.doesNotMatch(html, /onb-done[^>]*href="\/demo\/hk\/admin-work-shifts"/);
});

test('the step is ticked once the hospital has an active work shift', async () => {
  const { html } = await checklist({ ...base, workShiftNeeded: true, workShifts: 2 });
  assert.match(html, /class="onb-step onb-done" href="\/demo\/hk\/admin-work-shifts"/);
});

test('not shown when floor check-in is off, or when the server is older and does not say', async () => {
  assert.doesNotMatch((await checklist({ ...base, workShiftNeeded: false, workShifts: 0 })).html, /work-shifts/);
  assert.doesNotMatch((await checklist(base)).html, /work-shifts/);
});

test('the block stays until the work shift is added', async () => {
  const all = { ...base, firstCleaning: true, floorCheckedIn: true, workShiftNeeded: true };
  assert.equal((await checklist({ ...all, workShifts: 0 })).card.style.display, '');
  assert.equal((await checklist({ ...all, workShifts: 1 })).card.style.display, 'none');
});

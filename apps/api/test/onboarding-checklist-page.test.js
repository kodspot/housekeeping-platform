'use strict';

// Master plan M45: the admin home shows a new hospital what is done and what is next, each
// step a link to the page that does it, and the block goes away once every step is done.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./page-script');

async function checklist(answer) {
  const { page, el } = loadPage('admin-dashboard.html');
  const asked = [];
  page.App.apiFetchJson = async (url) => { asked.push(url); return answer; };
  page.App.orgPath = (p) => '/demo/hk/' + p;
  await page.loadOnboarding();
  return { asked, card: el('onboardingCard'), html: el('onboardingList').innerHTML };
}

const empty = { rooms: 0, scheduledRooms: 0, workers: 0, supervisors: 0, firstCleaning: false, floorPostersNeeded: true, floorCheckedIn: false };

test('a new hospital sees every step, each linked to its page, the first one marked next', async () => {
  const { asked, card, html } = await checklist(empty);
  assert.deepEqual(asked, ['/analytics/onboarding'], 'one small request');
  assert.equal(card.style.display, '');
  const links = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links, ['admin-locations', 'admin-locations', 'admin-qr-print', 'admin-workers', 'admin-supervisors', 'admin-cleaning'].map((p) => '/demo/hk/' + p));
  for (const word of ['rooms', 'schedules', 'floor posters', 'workers', 'supervisors', 'first cleaning']) assert.match(html, new RegExp(word, 'i'));
  assert.equal((html.match(/onb-next/g) || []).length, 1, 'one step is "next"');
  assert.match(html, /onb-next[^>]*>[^]*?rooms/i, 'the first step not done is next');
});

test('done steps are ticked; the poster step is left out when floor check-in is off', async () => {
  const { html } = await checklist({ ...empty, rooms: 150, scheduledRooms: 120, workers: 40, floorPostersNeeded: false });
  assert.doesNotMatch(html, /poster/i);
  assert.equal((html.match(/onb-done/g) || []).length, 3);
  assert.match(html, /120 of 150/);
  assert.match(html, /onb-next[^>]*>[^]*?supervisors/i);
});

test('the block disappears once everything is done, and stays hidden if the answer fails', async () => {
  const all = { rooms: 3, scheduledRooms: 3, workers: 1, supervisors: 1, firstCleaning: true, floorPostersNeeded: true, floorCheckedIn: true };
  assert.equal((await checklist(all)).card.style.display, 'none');
  assert.notEqual((await checklist(null)).card.style.display, '');
});

'use strict';

// BUGS.md U6: while something waits on the phone, the outbox note ("⏳ 1 room waiting to
// send") was fixed 14 px above the bottom of the screen, over the cleaning screen's sticky
// Submit bar, so a tap on the middle of Submit opened the waiting list instead.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.23' }, serviceWorkers: 'block' });

test('the waiting note never covers the cleaning Submit button', async ({ page, request }) => {
  const s = await setupHospital(request);
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);

  // One room waits on the phone (no network for cleaning records).
  await page.route('**/api/cleaning-records', (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue()));
  await page.evaluate((room) => window.Outbox.add({ locationId: room.id, locationName: room.name, shift: 'GENERAL', workerIds: [], photos: [], submittedAt: Date.now() }), s.rooms[0]);

  // This test is the form scrolled to its end before the worker list has arrived; the next
  // test is the form fully loaded. The list is held back until the check is made: when it
  // arrived between the scroll and the check, the form grew under the finger and the result
  // hung on a few pixels (it began to fail on CI when the form got its "Extra cleaning" line,
  // 30 Dec 2026; that in-between state is recorded under BUGS.md U7).
  let listMayCome;
  const held = new Promise((resolve) => { listMayCome = resolve; });
  await page.route('**/api/workers**', async (r) => { await held; r.continue().catch(() => {}); });

  await page.goto(`/s/${s.rooms[1].qrCode}`);
  await expect(page.locator('#locName')).toHaveText(s.rooms[1].name);
  await expect(page.locator('#outboxBadge')).toContainText('1 room waiting to send');
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  // What a finger at the middle of Submit would touch.
  const hit = await page.locator('#submitBtn').evaluate((b) => {
    const r = b.getBoundingClientRect();
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!el && (el === b || b.contains(el));
  });
  expect(hit, 'the middle of Submit is covered by the waiting note').toBe(true);
  listMayCome();
});

// U6, second case (found 2026-12-23): the Submit bar does not really stay at the bottom of
// the screen (see BUGS.md U7), so with the page scrolled to its very end it came to rest in
// the room left for the note, exactly under it. The first test only caught this when the
// worker list had loaded before it scrolled.
test('the waiting note never covers Submit: form fully loaded, at the top and at the very end', async ({ page, request }) => {
  const s = await setupHospital(request);
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  await page.route('**/api/cleaning-records', (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue()));
  await page.evaluate((room) => window.Outbox.add({ locationId: room.id, locationName: room.name, shift: 'GENERAL', workerIds: [], photos: [], submittedAt: Date.now() }), s.rooms[0]);

  await page.goto(`/s/${s.rooms[1].qrCode}`);
  await expect(page.locator('#outboxBadge')).toContainText('1 room waiting to send');
  await expect(page.locator('#workerList label')).toHaveCount(3); // the form is as tall as it gets
  // Free = wherever Submit is on the screen, the note shares no height with it and a finger
  // on its middle touches it. (Below the screen, not scrolled to yet, also counts as free.)
  const submit = () => page.locator('#submitBtn').evaluate((b) => {
    const r = b.getBoundingClientRect();
    const note = document.getElementById('outboxBadge').getBoundingClientRect();
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      onScreen: r.bottom <= window.innerHeight && r.top >= 0,
      free: (note.bottom <= r.top || note.top >= r.bottom) && !!el && (el === b || b.contains(el))
    };
  });
  const top = await submit();
  expect(!top.onScreen || top.free, 'at the top of the form').toBe(true);
  // The pages scroll smoothly (design-system.css); jump, so the check is made at rest.
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
  expect(await submit(), 'scrolled to the very end').toEqual({ onScreen: true, free: true });
});

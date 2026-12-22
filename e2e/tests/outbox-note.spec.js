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
});

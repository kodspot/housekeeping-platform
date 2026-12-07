'use strict';

// Bug U4: the cleaning screen loads the worker list when it opens and again when the
// supervisor picks the round (the roster depends on the round). On slow 3G the two loads
// overlap, and the later one redrew the list without the ticks made in between, so the
// supervisor got "Please select at least one worker". A tick (or untick) must survive.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.11' } });

test('a worker ticked while the list reloads on slow 3G stays ticked', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 562.5, downloadThroughput: 1.44e6 / 8, uploadThroughput: 675e3 / 8 });

  await page.goto(`/s/${s.rooms[0].qrCode}`);
  await expect(page.locator('#locName')).toHaveText(s.rooms[0].name, { timeout: 60_000 });
  // The supervisor picks the round at once, then ticks a worker as soon as the list shows.
  await page.locator('.cs-wrap:has(#shift) .cs-trigger').click();
  await page.locator('.cs-option', { hasText: 'General' }).click();
  const worker = page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input');
  await worker.check({ timeout: 60_000 });
  // Both loads finished: the tick is still there.
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(3000);
  await expect(worker).toBeChecked();
  await expect(page.locator('#workerCount')).toHaveText('1');
});

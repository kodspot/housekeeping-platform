'use strict';

// The supervisor's first screens on a slow mobile network (Chrome's "Slow 3G": 400 ms
// latency, 400 kbit/s each way), as in hospitals with weak coverage. Times are recorded
// in the report; the limits (bottom) catch a page that becomes much slower to open.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital } = require('./helpers');

test.use({
  ...devices['Pixel 7'],
  // Its own address, so the app's login limit counts each test file separately.
  extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.3' }
});

test('sign-in and the scan screen open on a slow network', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 50 * 1024, uploadThroughput: 50 * 1024 });

  const timings = {};
  const timed = async (name, fn) => { const t0 = Date.now(); await fn(); timings[name] = Date.now() - t0; };

  await timed('sign-in screen usable', async () => {
    await page.goto(`/${s.org.slug}/hk/supervisor-login`);
    await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible({ timeout: 60_000 });
  });
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await timed('scan screen usable after sign-in', async () => {
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page.locator('#startBtn')).toBeVisible({ timeout: 60_000 });
  });

  await testInfo.attach('slow-3g-timings.json', { body: JSON.stringify(timings, null, 2), contentType: 'application/json' });
  console.log('Slow 3G timings (ms):', JSON.stringify(timings));
  expect.soft(timings['sign-in screen usable'], 'sign-in screen on slow 3G (ms)').toBeLessThanOrEqual(LIMITS.signIn);
  expect.soft(timings['scan screen usable after sign-in'], 'scan screen on slow 3G (ms)').toBeLessThanOrEqual(LIMITS.scan);
});

// About 2.5 times the times measured when this test was written (2026-12-05: sign-in
// 4.0 s, scan 1.3-2.6 s), leaving room for slower CI machines.
const LIMITS = { signIn: 10_000, scan: 8_000 };

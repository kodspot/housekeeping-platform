'use strict';

// A supervisor's day on an old phone: one room cleaned with 5 camera photos, on a phone
// whose processor is 6 times slower than this computer's, on Chrome's "Fast 3G" network
// (562.5 ms latency, 1.44 Mbit/s down, 675 kbit/s up). Same method as kodspot-praxis
// e2e/performance.spec.ts. Times, upload size and the page's memory are recorded in the
// report; the limits (bottom) fail the test when a change makes the phone flow heavier.
//
// Memory here is the page's JavaScript memory (Chrome's JSHeapUsedSize). The whole-browser
// number is not used: the test tool itself loads the photo files into browser memory
// (+330 MB for 5 photos on an empty page, measured 2026-12-06), which a real phone does not.
// Real phone memory is measured on the Android emulator (scripts/android-phone-run.js).
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, trackUploads, cameraPhoto } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.7' } });

test('old phone on 3G: one room with 5 camera photos', async ({ page, request }, testInfo) => {
  test.setTimeout(300_000);
  const s = await setupHospital(request);
  const room = s.rooms[0];
  const photos = [];
  let cameraBytes = 0;
  // Saved as files and picked by path, as a phone's camera does. Handing the test tool the
  // photos as data instead makes it build them inside the page, which inflates page memory.
  for (let i = 1; i <= 5; i++) {
    const p = await cameraPhoto(`IMG_000${i}.jpg`, i === 2 ? 6 : undefined);
    const file = testInfo.outputPath(p.name);
    fs.writeFileSync(file, p.buffer);
    photos.push(file);
    cameraBytes += p.buffer.length;
  }
  const cameraKb = Math.round(cameraBytes / 1024);

  let uploadedBytes = 0;
  await trackUploads(page, (url, bytes) => { if (url.endsWith('/cleaning-records')) uploadedBytes += bytes; });
  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });

  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);

  // Old phone from here on: the room screen, the photos and the upload.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 562.5, downloadThroughput: 1.44e6 / 8, uploadThroughput: 675e3 / 8 });
  await cdp.send('Performance.enable');
  const heapMb = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return metrics.find((m) => m.name === 'JSHeapUsedSize').value / 1048576;
  };

  const t = {};
  const t0 = Date.now();
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 60_000 });
  t.roomScreenMs = Date.now() - t0;
  await page.locator('.cs-wrap:has(#shift) .cs-trigger').click();
  await page.locator('.cs-option', { hasText: 'General' }).click();
  const heapBefore = await heapMb();

  // Peak page memory while the photos are prepared, sampled every 250 ms.
  let heapPeak = heapBefore;
  let sampling = true;
  const sampler = (async () => { while (sampling) { heapPeak = Math.max(heapPeak, await heapMb()); await page.waitForTimeout(250); } })();
  const p0 = Date.now();
  await page.locator('#photoInput').setInputFiles(photos);
  // The supervisor sees progress and each photo as soon as it is ready, not a still screen.
  await expect(page.locator('#photoStatus')).toHaveText(/Preparing photo [1-5] of 5/);
  await expect(page.locator('#photoCount')).toHaveText('1', { timeout: 60_000 });
  t.firstPhotoShownMs = Date.now() - p0;
  await expect(page.locator('#photoCount')).toHaveText('5', { timeout: 120_000 });
  t.preparePhotosMs = Date.now() - p0;
  await expect(page.locator('#photoStatus')).toHaveText('');
  sampling = false;
  await sampler;
  const heapAfter = await heapMb();
  // Ticked after the photos, the usual order on a phone (ticks made earlier: worker-ticks.spec.js).
  const worker = page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input');
  await worker.check();
  await expect(worker).toBeChecked();

  const u0 = Date.now();
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  // Saved on the phone first (outbox): this is how long the supervisor waits.
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!', { timeout: 30_000 });
  t.savedShownMs = Date.now() - u0;
  // Then sent in the background while the supervisor can move on.
  await expect(page.locator('#successDetails')).toContainText('Photos uploaded: 5 of 5', { timeout: 240_000 });
  t.uploadMs = Date.now() - u0;
  t.roomTotalMs = Date.now() - t0;

  const result = {
    ...t,
    cameraKb,
    uploadKb: Math.round(uploadedBytes / 1024),
    pageMemoryMb: { beforePhotos: +heapBefore.toFixed(1), peakWhilePreparing: +heapPeak.toFixed(1), afterPhotos: +heapAfter.toFixed(1) },
  };
  await testInfo.attach('old-phone.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  console.log('Old phone, one room, 5 photos:', JSON.stringify(result));

  expect(pageErrors).toEqual([]);
  expect.soft(t.preparePhotosMs, 'waiting while 5 photos are prepared (ms)').toBeLessThanOrEqual(LIMITS.preparePhotosMs);
  expect.soft(t.firstPhotoShownMs, 'first photo shown well before the last is ready (ms)').toBeLessThanOrEqual(t.preparePhotosMs / 2);
  expect.soft(t.savedShownMs, 'supervisor waits for "Saved" (ms)').toBeLessThanOrEqual(LIMITS.savedShownMs);
  expect.soft(t.uploadMs, 'upload of 5 photos on 3G (ms)').toBeLessThanOrEqual(LIMITS.uploadMs);
  expect.soft(t.roomTotalMs, 'one room, screen open to saved (ms)').toBeLessThanOrEqual(LIMITS.roomTotalMs);
  expect.soft(result.uploadKb, 'upload size for 5 photos (KB)').toBeLessThanOrEqual(LIMITS.uploadKb);
  expect.soft(heapPeak, 'page memory peak while preparing (MB)').toBeLessThanOrEqual(LIMITS.pageMemoryPeakMb);
  expect.soft(heapAfter - heapBefore, 'page memory kept after the photos are ready (MB)').toBeLessThanOrEqual(LIMITS.pageMemoryKeptMb);
});

// Measured 2026-12-07 on the owner's PC with photos at 800 px (3 runs): preparing 4.7-5.5 s,
// first photo 2.0-2.2 s, upload 12.3-12.5 s, room 19.6-20.1 s, upload 885 KB (noise test
// photos; real photos are smaller), page memory peak 9-11 MB. At 1280 px the upload was 33.5 s
// and 2646 KB. With the outbox (2026-12-07) the supervisor sees "Saved" before the upload.
// Time limits leave room for slower CI machines; the upload time is set by the 3G
// speed and its size, so those limits are tighter.
const LIMITS = { savedShownMs: 3_000, preparePhotosMs: 15_000, uploadMs: 18_000, roomTotalMs: 35_000, uploadKb: 1_000, pageMemoryPeakMb: 30, pageMemoryKeptMb: 10 };

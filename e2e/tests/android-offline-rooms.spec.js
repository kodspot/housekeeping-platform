'use strict';

// Plan Phase 3 "done when", on the 2 GB Android emulator (this PC only, not in CI): a supervisor
// records three rooms with the network cut the whole time, and each arrives once, on the right
// day and round, when the network is back. The cut is real: the phone loses its tunnel to the
// test app (adb reverse --remove), for the pages and the service worker alike.
//   emulator -avd oldphone2gb -no-window -no-audio -no-snapshot-save
//   ANDROID_PHONE=1 npx playwright test tests/android-offline-rooms.spec.js
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect, _android } = require('@playwright/test');
const { setupHospital, cameraPhoto, auth, ok, pickRound, todayIST } = require('./helpers');

const sdk = process.env.ANDROID_HOME || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
const adbPath = fs.existsSync(path.join(sdk, 'platform-tools', 'adb.exe')) ? path.join(sdk, 'platform-tools', 'adb.exe') : 'adb';
const adb = (...args) => execFileSync(adbPath, args, { encoding: 'utf8' });

test.skip(!process.env.ANDROID_PHONE, 'needs the Android emulator (ANDROID_PHONE=1)');

async function records(request, s, room) {
  const body = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) }));
  return body.records || body.data || body;
}

// What the page, and the module service worker itself, can reach.
const reaches = (page) => page.evaluate(() => fetch('/health?control=' + Date.now(), { cache: 'no-store' }).then(() => 'reached', () => 'cut'));
// The module worker fetches pages it does not keep from the network itself and answers the app's
// offline page when that fails (Playwright gives no worker handle on Android, so ask through it).
const workerReaches = (page, slug) => page.evaluate((u) => fetch(u, { cache: 'no-store' }).then((r) => r.text())
  .then((t) => (t.includes("You're Offline") ? 'cut' : 'reached'), () => 'cut'), `/${slug}/hk/supervisor-my-day?control=${Date.now()}`);

test('2 GB Android phone, network cut the whole time: three rooms recorded, each sent once', async ({ request }, testInfo) => {
  test.setTimeout(900_000);
  const s = await setupHospital(request);
  const rooms = s.rooms.slice(0, 3);
  expect(rooms).toHaveLength(3);
  const photo = (await cameraPhoto('IMG_401.jpg')).buffer.toString('base64');

  const [device] = await _android.devices();
  expect(device, 'an Android emulator or phone is connected').toBeTruthy();
  const base = testInfo.project.use.baseURL;
  const port = new URL(base).port;
  adb('reverse', `tcp:${port}`, `tcp:${port}`);
  adb('shell', 'pm', 'clear', 'com.android.chrome'); // fresh Chrome: no worker, cache or sign-in from earlier runs
  const context = await device.launchBrowser({ timezoneId: 'Asia/Kolkata', locale: 'en-IN', extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.9' } });
  try {
    const page = await context.newPage();

    // Online, as every morning: sign in (the module worker starts), open each room once.
    await page.goto(`${base}/${s.org.slug}/hk/supervisor-login`);
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller !== null, null, { timeout: 120_000 });
    await page.locator('#email').fill(s.supEmail);
    await page.locator('#password').fill(s.password);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/supervisor-scan/, { timeout: 60_000 });
    for (const room of rooms) {
      await page.goto(`${base}/s/${room.qrCode}`);
      await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 60_000 });
      await expect(page.locator('#workerList label', { hasText: s.workers[0].name })).toBeVisible({ timeout: 60_000 });
    }
    await page.goto(`${base}/${s.org.slug}/hk/supervisor-scan`);
    await expect(page.locator('#manualCode')).toBeVisible({ timeout: 60_000 });
    expect(await reaches(page), 'control: online').toBe('reached');
    expect(await workerReaches(page, s.org.slug), 'control: the worker reaches the server online').toBe('reached');

    // The network is gone, for the pages and the service worker (Chrome keeps its open connection
    // through the tunnel, so removing the tunnel alone is not enough).
    await context.setOffline(true);
    adb('reverse', '--remove', `tcp:${port}`);
    expect(await reaches(page), 'control: the page is cut off').toBe('cut');
    const w = await workerReaches(page, s.org.slug);
    console.log('service worker while cut:', w);
    expect(w, 'control: the service worker is cut off too').toBe('cut');

    for (const [i, room] of rooms.entries()) {
      await page.goto(`${base}/${s.org.slug}/hk/supervisor-scan`);
      await page.locator('#manualCode').fill(room.qrCode);
      await page.getByRole('button', { name: 'Look Up' }).click();
      await expect(page.locator('#locationCard h3')).toHaveText(room.name, { timeout: 60_000 });
      await page.getByRole('link', { name: 'Cleaning Record' }).click();
      await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 60_000 });
      await expect(page.locator('#workerList label', { hasText: s.workers[0].name })).toBeVisible({ timeout: 60_000 });
      await pickRound(page, 'General');
      // A camera file reaches the page as file data; built here from a small JPEG (the worker would
      // not pass a Playwright route, and the network is cut).
      await page.evaluate((b64) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], 'IMG_401.jpg', { type: 'image/jpeg' }));
        const input = document.getElementById('photoInput');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, photo);
      await expect(page.locator('#photoCount')).toHaveText('1', { timeout: 120_000 });
      const tick = page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input');
      await tick.check(); await expect(tick).toBeChecked();
      await page.locator('#submitBtn').click();
      await page.locator('#_cfmYes').click();
      await expect(page.locator('#successView')).toContainText('Cleaning Saved!', { timeout: 60_000 });
      await expect(page.locator('#sendStatus')).toContainText('No network', { timeout: 60_000 });
      console.log(`room ${i + 1} saved on the phone with no network`);
    }
    for (const room of rooms) expect(await records(request, s, room), 'nothing reached the server yet').toHaveLength(0);

    // The network is back: the three records are sent, each once.
    adb('reverse', `tcp:${port}`, `tcp:${port}`);
    await context.setOffline(false);
    expect(await reaches(page), 'control: online again').toBe('reached');
    await page.goto(`${base}/${s.org.slug}/hk/supervisor-scan`);
    await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 180_000 });
    for (const room of rooms) await expect.poll(async () => (await records(request, s, room)).length, { timeout: 120_000 }).toBe(1);
    await page.waitForTimeout(3000); // and no second copy arrives later
    const today = todayIST();
    for (const room of rooms) {
      const saved = await records(request, s, room);
      expect(saved, room.name).toHaveLength(1);
      expect(saved[0].shift, 'the round chosen on the phone').toBe('GENERAL');
      expect(new Date(saved[0].cleanedAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }), 'India day of the cleaning').toBe(today);
    }
    console.log('Android: three rooms recorded with no network, each sent once on the right day and round');
  } finally {
    try { adb('reverse', `tcp:${port}`, `tcp:${port}`); } catch (e) { console.error('could not restore the tunnel', e); }
    await context.close();
    await device.close();
  }
});

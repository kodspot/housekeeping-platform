'use strict';

// The old-phone room journey (old-phone.spec.js) in real Android Chrome on a 2 GB RAM
// virtual phone, to measure what desktop Chrome cannot: Chrome's real memory on Android.
// Runs only on a PC with the Android emulator started (not in CI). One-time setup with the
// Android SDK (Android Studio installs it; tools in %LOCALAPPDATA%\Android\Sdk):
//
//   avdmanager create avd -n oldphone2gb -k "system-images;android-34;google_apis;x86_64" -d pixel_3a
//   then in %USERPROFILE%\.android\avd\oldphone2gb.avd\config.ini: hw.ramSize=2048, hw.cpu.ncore=2
//
// Each time:
//   emulator -avd oldphone2gb -no-window -no-audio -no-snapshot-save
//   ANDROID_PHONE=1 npx playwright test tests/android-phone.spec.js
//   ANDROID_PHONE=1 ANDROID_MEMORY_FULL=1 npx ...   (phone memory filled first, ~150 MB left;
//   needs `adb root`, which emulator images without Play Store allow)
//
// Memory is Android's own count (PSS, from `adb shell dumpsys meminfo`) for all Chrome
// processes together, sampled before, during and after the photos.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect, _android } = require('@playwright/test');
const { setupHospital, trackUploads, cameraPhoto, auth, ok, pickRound } = require('./helpers');

const sdk = process.env.ANDROID_HOME || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
const adbPath = fs.existsSync(path.join(sdk, 'platform-tools', 'adb.exe')) ? path.join(sdk, 'platform-tools', 'adb.exe') : 'adb';
const adb = (...args) => execFileSync(adbPath, args, { encoding: 'utf8' });

// Total PSS in MB of every Chrome process (browser, GPU, renderers).
function chromeMb() {
  const section = adb('shell', 'dumpsys', 'meminfo').split(/Total PSS by process:/)[1] || '';
  // Only the first list (by process) counts; later lists repeat the same processes.
  let kb = 0;
  for (const line of section.split(/\n\s*\n/)[0].split('\n')) {
    const m = line.match(/^\s*([\d,]+)K: com\.android\.chrome\b/);
    if (m) kb += Number(m[1].replace(/,/g, ''));
  }
  return Math.round(kb / 1024);
}

// Fills RAM like a phone with many apps open: random data (zram swap cannot shrink it) in a
// memory-only folder, until about leaveMb is left. Removed again after the test.
function fillPhoneMemory(leaveMb) {
  const avail = () => Number(adb('shell', 'cat', '/proc/meminfo').match(/MemAvailable:\s+(\d+)/)[1]) / 1024;
  const fillMb = Math.max(0, Math.round(avail() - leaveMb));
  adb('shell', `mkdir -p /mnt/memfill && mount -t tmpfs -o size=${fillMb + 50}m tmpfs /mnt/memfill && dd if=/dev/urandom of=/mnt/memfill/fill bs=1048576 count=${fillMb} 2>/dev/null`);
  console.log(`Phone memory filled with ${fillMb} MB; available now ${Math.round(avail())} MB`);
}

test.skip(!process.env.ANDROID_PHONE, 'needs the Android emulator (ANDROID_PHONE=1)');

test('2 GB Android phone on 3G: one room with 5 camera photos', async ({ request }, testInfo) => {
  test.setTimeout(600_000);
  const s = await setupHospital(request);
  const room = s.rooms[0];
  const photos = [];
  for (let i = 1; i <= 5; i++) {
    const p = await cameraPhoto(`IMG_000${i}.jpg`, i === 2 ? 6 : undefined);
    const file = testInfo.outputPath(p.name);
    fs.writeFileSync(file, p.buffer);
    photos.push(file);
  }

  const [device] = await _android.devices();
  expect(device, 'an Android emulator or phone is connected').toBeTruthy();
  const port = new URL(testInfo.project.use.baseURL).port;
  adb('reverse', `tcp:${port}`, `tcp:${port}`); // the phone's 127.0.0.1 reaches this PC's test app
  adb('shell', 'pm', 'clear', 'com.android.chrome'); // fresh Chrome: no sign-in or cache from an earlier run
  if (process.env.ANDROID_MEMORY_FULL) fillPhoneMemory(Number(process.env.ANDROID_MEMORY_LEFT_MB) || 150);
  const context = await device.launchBrowser({ timezoneId: 'Asia/Kolkata', locale: 'en-IN', extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.8' } });
  try {
    const page = await context.newPage();
    const base = testInfo.project.use.baseURL;
    await page.route('**/__test-photo/*', (route) => route.fulfill({ path: photos.find((f) => route.request().url().endsWith('/' + path.basename(f))), contentType: 'image/jpeg' }));
    let uploadedBytes = 0;
    await trackUploads(page, (url, bytes) => { if (url.endsWith('/cleaning-records')) uploadedBytes += bytes; });

    const mem = { chromeOpenMb: chromeMb() };
    await page.goto(`${base}/${s.org.slug}/hk/supervisor-login`);
    await page.locator('#email').fill(s.supEmail);
    await page.locator('#password').fill(s.password);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/supervisor-scan/, { timeout: 60_000 });
    mem.scanScreenMb = chromeMb();

    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 562.5, downloadThroughput: 1.44e6 / 8, uploadThroughput: 675e3 / 8 });

    const t = {};
    const t0 = Date.now();
    await page.goto(`${base}/s/${room.qrCode}`);
    await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 60_000 });
    t.roomScreenMs = Date.now() - t0;
    await pickRound(page, 'General');
    mem.roomScreenMb = chromeMb();

    let peak = mem.roomScreenMb;
    let sampling = true;
    const sampler = (async () => { while (sampling) { peak = Math.max(peak, chromeMb()); await new Promise((r) => setTimeout(r, 300)); } })();
    const p0 = Date.now();
    // Handed to the page as file data, as a camera file reaches it. setInputFiles cannot pass a
    // path to a phone: it would build the files inside the page's JavaScript and inflate memory.
    await page.evaluate(async (names) => {
      const dt = new DataTransfer();
      for (const n of names) dt.items.add(new File([await (await fetch('/__test-photo/' + n)).blob()], n, { type: 'image/jpeg' }));
      const input = document.getElementById('photoInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, photos.map((f) => path.basename(f)));
    await expect(page.locator('#photoCount')).toHaveText('5', { timeout: 180_000 });
    t.preparePhotosMs = Date.now() - p0;
    sampling = false;
    await sampler;
    mem.peakWhilePreparingMb = peak;
    mem.photosReadyMb = chromeMb();

    const worker = page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input');
    await worker.check();
    await expect(worker).toBeChecked();
    const u0 = Date.now();
    await page.locator('#submitBtn').click();
    await page.locator('#_cfmYes').click();
    await expect(page.locator('#successDetails')).toContainText('Photos uploaded: 5 of 5', { timeout: 300_000 });
    t.uploadMs = Date.now() - u0;
    t.roomTotalMs = Date.now() - t0;
    mem.afterUploadMb = chromeMb();

    const free = adb('shell', 'cat', '/proc/meminfo').match(/MemAvailable:\s+(\d+)/);
    const result = { ...t, uploadKb: Math.round(uploadedBytes / 1024), chromeMemoryMb: mem, phoneMemAvailableMb: free ? Math.round(Number(free[1]) / 1024) : null };
    await testInfo.attach('android-phone.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    console.log('Android 2 GB phone, one room, 5 photos:', JSON.stringify(result));
  } finally {
    await context.close();
    await device.close();
    if (process.env.ANDROID_MEMORY_FULL) adb('shell', 'umount /mnt/memfill; rmdir /mnt/memfill 2>/dev/null; true');
  }
});

// Android closes Chrome while a record waits to be sent (full memory, or the supervisor
// swipes it away): the record is kept on the phone and sent once Chrome is opened again.
test('Chrome closed by Android with a record waiting: sent once after reopening', async ({ request }, testInfo) => {
  test.setTimeout(600_000);
  const s = await setupHospital(request);
  const room = s.rooms[0];
  const photos = [];
  for (let i = 1; i <= 3; i++) {
    const p = await cameraPhoto(`IMG_20${i}.jpg`);
    const file = testInfo.outputPath(p.name);
    fs.writeFileSync(file, p.buffer);
    photos.push(file);
  }
  const base = testInfo.project.use.baseURL;
  const port = new URL(base).port;
  const options = { timezoneId: 'Asia/Kolkata', locale: 'en-IN', extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.13' } };
  let [device] = await _android.devices();
  expect(device, 'an Android emulator or phone is connected').toBeTruthy();
  adb('reverse', `tcp:${port}`, `tcp:${port}`);
  adb('shell', 'pm', 'clear', 'com.android.chrome');
  let context = await device.launchBrowser(options);
  const page = await context.newPage();
  await page.route('**/__test-photo/*', (route) => route.fulfill({ path: photos.find((f) => route.request().url().endsWith('/' + path.basename(f))), contentType: 'image/jpeg' }));
  await page.goto(`${base}/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/, { timeout: 60_000 });
  await page.goto(`${base}/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 60_000 });
  await pickRound(page, 'General');
  await page.evaluate(async (names) => {
    const dt = new DataTransfer();
    for (const n of names) dt.items.add(new File([await (await fetch('/__test-photo/' + n)).blob()], n, { type: 'image/jpeg' }));
    const input = document.getElementById('photoInput');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, photos.map((f) => path.basename(f)));
  await expect(page.locator('#photoCount')).toHaveText('3', { timeout: 120_000 });
  const worker = page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input');
  await worker.check();

  // No network when Submit is pressed.
  // The browser is offline too: the route alone goes away while Chrome is being closed, and an
  // outbox retry at that moment reached the server (seen 1 in 4 runs on the emulator).
  await context.setOffline(true);
  await page.route('**/api/**', (r) => r.abort('internetdisconnected'));
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
  await expect(page.locator('#sendStatus')).toContainText('No network', { timeout: 30_000 });
  expect(await page.evaluate(() => Outbox.all().then((i) => i.length))).toBe(1);

  // Android closes Chrome.
  await context.close().catch((e) => console.warn('context already gone', e.message));
  adb('shell', 'am', 'force-stop', 'com.android.chrome');
  await device.close();
  const recordsNow = async () => {
    const b = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) }));
    return (b.records || b.data || b).length;
  };
  expect(await recordsNow(), 'nothing reached the server yet').toBe(0);

  // The supervisor opens the app again; the network is fine now.
  [device] = await _android.devices();
  context = await device.launchBrowser(options);
  try {
    const again = await context.newPage();
    await again.goto(`${base}/${s.org.slug}/hk/supervisor-scan`);
    await expect(again.locator('#outboxBadge')).toHaveCount(0, { timeout: 60_000 });
    await expect.poll(recordsNow, { timeout: 60_000 }).toBe(1);
    await again.waitForTimeout(3000);
    expect(await recordsNow(), 'saved exactly once').toBe(1);
    console.log('Android: record waiting through a Chrome force-stop was sent once after reopening');
  } finally {
    await context.close();
    await device.close();
  }
});

// Bug U5 on a real Android Chrome: the supervisor has taken photos and ticked a worker, opens
// the camera (Chrome goes to the background) and Android closes Chrome for memory. Back in
// the room, the form is still there (plan P1).
test('Chrome closed while the camera is open: photos and ticks come back', async ({ request }, testInfo) => {
  test.setTimeout(600_000);
  const s = await setupHospital(request);
  const room = s.rooms[0];
  const photos = [];
  for (let i = 1; i <= 2; i++) {
    const p = await cameraPhoto(`IMG_40${i}.jpg`);
    const file = testInfo.outputPath(p.name);
    fs.writeFileSync(file, p.buffer);
    photos.push(file);
  }
  const base = testInfo.project.use.baseURL;
  const port = new URL(base).port;
  const options = { timezoneId: 'Asia/Kolkata', locale: 'en-IN', extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.15' } };
  let [device] = await _android.devices();
  adb('reverse', `tcp:${port}`, `tcp:${port}`);
  adb('shell', 'pm', 'clear', 'com.android.chrome');
  let context = await device.launchBrowser(options);
  const page = await context.newPage();
  await page.route('**/__test-photo/*', (route) => route.fulfill({ path: photos.find((f) => route.request().url().endsWith('/' + path.basename(f))), contentType: 'image/jpeg' }));
  await page.goto(`${base}/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/, { timeout: 60_000 });
  await page.goto(`${base}/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 60_000 });
  await page.evaluate(async (names) => {
    const dt = new DataTransfer();
    for (const n of names) dt.items.add(new File([await (await fetch('/__test-photo/' + n)).blob()], n, { type: 'image/jpeg' }));
    const input = document.getElementById('photoInput');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, photos.map((f) => path.basename(f)));
  await expect(page.locator('#photoCount')).toHaveText('2', { timeout: 120_000 });
  await page.locator('#workerList label', { hasText: s.workers[1].name }).locator('input').check();
  await page.waitForTimeout(1500);

  // The camera opens (Chrome to the background), then Android closes Chrome.
  adb('shell', 'am', 'start', '-a', 'android.media.action.IMAGE_CAPTURE');
  await new Promise((r) => setTimeout(r, 3000));
  await context.close().catch((e) => console.warn('context already gone', e.message));
  adb('shell', 'am', 'force-stop', 'com.android.chrome');
  adb('shell', 'input', 'keyevent', 'BACK');
  await device.close();

  [device] = await _android.devices();
  context = await device.launchBrowser(options);
  try {
    const again = await context.newPage();
    await again.goto(`${base}/s/${room.qrCode}`);
    await expect(again.locator('#photoCount')).toHaveText('2', { timeout: 60_000 });
    await expect(again.locator('#workerList label', { hasText: s.workers[1].name }).locator('input')).toBeChecked({ timeout: 60_000 });
    console.log('Android: photos and ticks came back after Chrome was closed with the camera open');
  } finally {
    await context.close();
    await device.close();
  }
});

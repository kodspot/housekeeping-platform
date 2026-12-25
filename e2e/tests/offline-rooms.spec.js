'use strict';

// No network at all (master audit M9, bug U3): a supervisor can still record a room opened online
// earlier (its look-ups are kept for up to two days, until someone signs in or out). The module
// service worker keeps the scan and cleaning screens and their look-ups; Submit saves the record
// on the phone (outbox.js) and it is sent once when the network is back. A room never opened
// says there is no network.
//
// The service worker is NOT blocked here. context.setOffline cuts the pages and, in this
// Playwright, the service worker's own requests too (page.route would miss those); each cut
// is proved with a request made by the service worker itself.
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, cameraPhoto, auth, ok, PASSWORD, pickRound } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.25' } });

// A request from the service worker itself: is the server reachable from there?
async function workerReaches(context) {
  const [worker] = context.serviceWorkers().filter((w) => w.url().endsWith('/hk/sw.js'));
  expect(worker, 'the module service worker is running').toBeTruthy();
  return worker.evaluate(() => fetch('/health?control=' + Date.now(), { cache: 'no-store' }).then((r) => 'reached ' + r.status, (e) => 'cut: ' + e.message));
}

async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null); // the module worker started
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
}

async function records(request, s, room) {
  const body = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) }));
  return body.records || body.data || body;
}

async function openRoomOnline(page, s, room) {
  await page.goto(`/s/${room.qrCode}`); // the phone camera's address for a room QR
  await expect(page.locator('#locName')).toHaveText(room.name);
  await expect(page.locator('#workerList label', { hasText: s.workers[0].name })).toBeVisible();
  await pickRound(page, 'General');
  await expect(page.locator('#workerList label', { hasText: s.workers[0].name })).toBeVisible();
}

test('no network: a room opened online before is recorded on the phone, sent once later', async ({ page, context, request }, testInfo) => {
  test.setTimeout(180_000);
  const s = await setupHospital(request);
  const [roomA, roomB, neverOpened] = s.rooms;
  const p = await cameraPhoto('IMG_301.jpg');
  const photo = testInfo.outputPath(p.name); fs.writeFileSync(photo, p.buffer);

  // Online, as every day: sign in (the module worker starts on the sign-in page), open two rooms.
  await signIn(page, s);
  await openRoomOnline(page, s, roomA);
  await openRoomOnline(page, s, roomB);
  await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
  await expect(page.locator('#manualCode')).toBeVisible();
  expect(await workerReaches(context), 'control: the worker reaches the server while online').toBe('reached 200');

  // The network is gone, for the pages and the service worker.
  await context.setOffline(true);
  expect(await workerReaches(context), 'control: the worker is cut off too').toMatch(/^cut: /);
  expect(await page.evaluate(() => fetch('/health?control=' + Date.now(), { cache: 'no-store' }).then(() => 'reached', () => 'cut')), 'control: the page is cut off').toBe('cut');

  // The next room, from the Scan screen: looked up, then its cleaning screen with the workers.
  await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
  await page.locator('#manualCode').fill(roomB.qrCode);
  await page.getByRole('button', { name: 'Look Up' }).click();
  await expect(page.locator('#locationCard h3')).toHaveText(roomB.name);
  await page.getByRole('link', { name: 'Cleaning Record' }).click();
  await expect(page.locator('#locName')).toHaveText(roomB.name);
  for (const w of s.workers) await expect(page.locator('#workerList label', { hasText: w.name })).toBeVisible();

  await pickRound(page, 'General');
  await page.locator('#photoInput').setInputFiles([photo]);
  await expect(page.locator('#photoCount')).toHaveText('1', { timeout: 60_000 });
  const tick = page.locator('#workerList label', { hasText: s.workers[1].name }).locator('input');
  await tick.check(); await expect(tick).toBeChecked();
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
  await expect(page.locator('#sendStatus')).toContainText('No network');
  expect(await records(request, s, roomB), 'nothing reached the server yet').toHaveLength(0);

  // A room never opened on this phone: a clear "no network" answer, the screen keeps working.
  await page.locator('#scanNextLink').click();
  await page.locator('#manualCode').fill(neverOpened.qrCode);
  await page.getByRole('button', { name: 'Look Up' }).click();
  await expect(page.locator('.toast', { hasText: 'Network error. Please check your connection.' }).last()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.toast', { hasText: 'Failed to look up location' }).last()).toBeVisible();
  await expect(page.locator('#locationCard')).toBeHidden();
  await expect(page.locator('#manualCode')).toBeEditable();
  await expect(page.locator('#outboxBadge')).toContainText('1 room waiting to send');
  // A page that is not kept: the app's own offline page, not Chrome's error page (U3).
  await page.goto(`/${s.org.slug}/hk/supervisor-my-day`);
  await expect(page.locator('h1')).toHaveText("You're Offline");

  // The network is back: the record is sent, once.
  await context.setOffline(false);
  expect(await workerReaches(context), 'control: the network is back').toBe('reached 200');
  await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
  await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(async () => (await records(request, s, roomB)).length, { timeout: 60_000 }).toBe(1);
  await page.waitForTimeout(3000); // and no second copy arrives later
  const saved = await records(request, s, roomB);
  expect(saved).toHaveLength(1);
  expect(saved[0].supervisor.name).toBe(s.supName);

  // What was kept belongs to this supervisor: signing out clears it.
  expect(await page.evaluate(() => caches.has('kodspot-answers')), 'look-ups were kept').toBe(true);
  await page.evaluate(() => { App.logoutSup(); }); // what every Logout button calls
  await expect(page).toHaveURL(/supervisor-login/);
  await expect.poll(() => page.evaluate(() => caches.has('kodspot-answers'))).toBe(false);
});

// Floor check-in on (hospital setting): a floor poster scanned online before is found from what
// the phone kept, and its check-in can still be saved on the phone, as when it cannot be looked up.
test('no network, floor check-in on: a floor poster scanned before still saves the check-in on the phone', async ({ page, context, request }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  const floor = s.floors[1];
  const poster = `https://app.example.invalid/a/${floor.qrCode}`;
  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
  await page.evaluate((url) => window.lookupCode(url), poster);
  await expect(page.locator('#checkInSection')).toContainText('Mark your own attendance above first.');

  await context.setOffline(true);
  expect(await workerReaches(context), 'control: the worker is cut off').toMatch(/^cut: /);
  await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
  await page.evaluate((url) => window.lookupCode(url), poster);
  await expect(page.locator('#locationCard h3')).toHaveText(floor.name);
  const save = page.getByRole('button', { name: 'Save floor check-in on this phone' });
  await expect(save).toBeVisible({ timeout: 30_000 });
  await save.click();
  await expect(page.locator('#checkInSection')).toContainText('Check-in saved on this phone');
  await expect(page.locator('#outboxBadge')).toContainText('1 floor check-in waiting to send');

  await context.setOffline(false);
  await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  const supToken = await page.evaluate(() => localStorage.getItem('sup_token'));
  const { checkIns } = await ok(await request.get('/api/floor-check-ins/mine', { headers: auth(supToken) }));
  expect(checkIns.map((c) => [c.floorName, c.active])).toEqual([['Main Building → Floor 2', true]]);
});

'use strict';

// Floor check-in, step 2 (owner decisions 2026-12-23): a supervisor scans the floor poster
// on the Scan screen and checks in on that floor. The first check-in of the day waits for
// the supervisor's own attendance (decision 5). New hospitals start with check-in on.
const { test, expect, devices } = require('@playwright/test');
const fs = require('node:fs');
const { setupHospital, PASSWORD, auth, todayIST, ok, cameraPhoto, pickRound } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.21' } });

test('a supervisor checks in on a floor from the Scan screen, after marking own attendance', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  const scanPoster = () => page.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${s.floors[1].qrCode}`);

  // Own attendance not marked yet: asked first, button off.
  await scanPoster();
  const box = page.locator('#checkInSection');
  await expect(box).toContainText('Mark your own attendance above first.');
  await expect(box.getByRole('button', { name: 'Check in on this floor' })).toBeDisabled();

  // The admin marks the supervisor present (same as the supervisor's own selfie mark).
  const supToken = await page.evaluate(() => localStorage.getItem('sup_token'));
  const me = await (await request.get(`/api/attendance/my-worker?date=${todayIST()}`, { headers: auth(supToken) })).json();
  const marked = await request.post('/api/attendance/admin-edit-full', {
    headers: auth(s.admin),
    data: { workerId: me.worker.id, date: todayIST(), targetShift: 'GENERAL', status: 'PRESENT', editReason: 'e2e: supervisor present' }
  });
  expect(marked.ok(), await marked.text()).toBeTruthy();

  await scanPoster();
  await box.getByRole('button', { name: 'Check in on this floor' }).click();
  await expect(page.locator('.toast', { hasText: 'Checked in on Main Building → Floor 2' }).last()).toBeVisible();
  await expect(box).toContainText('✓ Checked in on Main Building → Floor 2 until');

  // A room on that floor shows no check-in box (a room QR counts only with that setting).
  await page.evaluate((code) => window.lookupCode(code), s.rooms[2].qrCode);
  await expect(page.locator('#locationCard h3')).toHaveText('ICU 201');
  await expect(page.locator('#checkInSection')).toBeHidden();
});

test('the cleaning screen asks for the floor check-in before any photo, then opens the form', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);

  // ICU 201 is on Floor 2; not checked in yet.
  await page.goto(`/s/${s.rooms[2].qrCode}`);
  await expect(page.locator('#locName')).toHaveText('ICU 201');
  await expect(page.locator('#checkInGate')).toContainText('Check in on Main Building → Floor 2 first');
  await expect(page.locator('#cleanForm')).toBeHidden();
  await expect(page.locator('#checkInGateScan')).toHaveAttribute('href', `/${s.org.slug}/hk/supervisor-scan`);

  // Checked in (same as the Scan screen's button), the room opens normally.
  const supToken = await page.evaluate(() => localStorage.getItem('sup_token'));
  const ci = await request.post('/api/floor-check-ins', { headers: auth(supToken), data: { locationId: s.floors[1].id } });
  expect(ci.status(), await ci.text()).toBe(201);
  await page.goto(`/s/${s.rooms[2].qrCode}`);
  await expect(page.locator('#locName')).toHaveText('ICU 201');
  await expect(page.locator('#cleanForm')).toBeVisible();
  await expect(page.locator('#checkInGate')).toBeHidden();
});

async function signInAndMarkPresent(page, request, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  const supToken = await page.evaluate(() => localStorage.getItem('sup_token'));
  const me = await (await request.get(`/api/attendance/my-worker?date=${todayIST()}`, { headers: auth(supToken) })).json();
  const marked = await request.post('/api/attendance/admin-edit-full', {
    headers: auth(s.admin),
    data: { workerId: me.worker.id, date: todayIST(), targetShift: 'GENERAL', status: 'PRESENT', editReason: 'e2e: supervisor present' }
  });
  expect(marked.ok(), await marked.text()).toBeTruthy();
  return supToken;
}

async function checkInsOf(request, supToken) {
  const { checkIns } = await (await request.get('/api/floor-check-ins/mine', { headers: auth(supToken) })).json();
  return checkIns.map((c) => [c.floorName, c.active]);
}

// Owner review 2026-12-30: he started at a room. The selfie there is the day's attendance only;
// the room's card must say that the floor check-in is still missing, and stop saying so after it.
test('starting at a room: the card says the floor check-in is missing, until the poster is scanned', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  await signInAndMarkPresent(page, request, s);
  const scanRoom = () => page.evaluate((code) => window.lookupCode(code), s.rooms[2].qrCode);

  await scanRoom();
  await expect(page.locator('#locationCard h3')).toHaveText('ICU 201');
  await expect(page.locator('#attSection')).toContainText('You are already marked Present for today');
  const box = page.locator('#checkInSection');
  await expect(box).toContainText('Not checked in on Main Building → Floor 2 yet. Scan that floor\'s check-in poster first, then scan this room again.');
  await expect(box.getByRole('button')).toHaveCount(0); // a room's QR does not check in here

  await page.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${s.floors[1].qrCode}`);
  await box.getByRole('button', { name: 'Check in on this floor' }).click();
  await expect(box).toContainText('✓ Checked in on Main Building → Floor 2 until');

  await scanRoom();
  await expect(page.locator('#locationCard h3')).toHaveText('ICU 201');
  await expect(box).toBeHidden();
});

test('no network when pressing "Check in": kept on the phone, sent when the network is back', async ({ page, context, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  const supToken = await signInAndMarkPresent(page, request, s);
  await page.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${s.floors[1].qrCode}`);
  const box = page.locator('#checkInSection');
  await expect(box.getByRole('button', { name: 'Check in on this floor' })).toBeEnabled();

  await context.setOffline(true);
  await box.getByRole('button', { name: 'Check in on this floor' }).click();
  await expect(box).toContainText('⏳ Check-in saved on this phone');
  await expect(page.locator('#outboxBadge')).toContainText('1 floor check-in waiting to send');

  await context.setOffline(false);
  await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  expect(await checkInsOf(request, supToken)).toEqual([['Main Building → Floor 2', true]]);
});

test('no network when scanning the poster: the code is kept on the phone and checked in later', async ({ page, context, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  const supToken = await signInAndMarkPresent(page, request, s);
  // Any scan with network first, so the phone knows this hospital uses check-in.
  await page.evaluate((code) => window.lookupCode(code), s.rooms[0].qrCode);
  await expect(page.locator('#locationCard h3')).toHaveText('Ward 101');

  await context.setOffline(true);
  await page.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${s.floors[1].qrCode}`);
  const save = page.getByRole('button', { name: 'Save floor check-in on this phone' });
  await expect(save).toBeVisible({ timeout: 30_000 });
  await save.click();
  await expect(page.locator('#outboxBadge')).toContainText('1 floor check-in waiting to send');

  await context.setOffline(false);
  await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  expect(await checkInsOf(request, supToken)).toEqual([['Main Building → Floor 2', true]]);
});

test.describe('check-in waiting on the phone, then a room on that floor', () => {
  // The service worker is blocked so page.route sees every request (as in phone-outbox.spec.js).
  test.use({ serviceWorkers: 'block' });

  test('the room\'s record waits behind the check-in and is accepted once both are sent', async ({ page, request }, testInfo) => {
    test.setTimeout(120_000);
    const s = await setupHospital(request, undefined, { floorCheckIn: true });
    await signInAndMarkPresent(page, request, s);
    // Check-ins cannot reach the server (weak signal); everything else works.
    const blockCheckIns = (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue());
    await page.route('**/api/floor-check-ins', blockCheckIns);

    await page.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${s.floors[1].qrCode}`);
    await page.locator('#checkInSection').getByRole('button', { name: 'Check in on this floor' }).click();
    await expect(page.locator('#checkInSection')).toContainText('⏳ Check-in saved on this phone');

    // ICU 201 is on Floor 2: the check-in waiting on the phone counts, so the form opens.
    const room = s.rooms[2];
    await page.goto(`/s/${room.qrCode}`);
    await expect(page.locator('#locName')).toHaveText(room.name);
    await expect(page.locator('#cleanForm')).toBeVisible();
    await expect(page.locator('#checkInGate')).toBeHidden();
    await pickRound(page, 'General');
    const p = await cameraPhoto('IMG_201.jpg');
    const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
    await page.locator('#photoInput').setInputFiles([f]);
    await expect(page.locator('#photoCount')).toHaveText('1', { timeout: 60_000 });
    await page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input').check();
    // The waiting note covers the middle of Submit (BUGS.md U6): tap its left side, as a person would.
    await page.locator('#submitBtn').click({ position: { x: 15, y: 10 } });
    await page.locator('#_cfmYes').click();
    await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
    await expect(page.locator('#outboxBadge')).toContainText('1 room and 1 floor check-in waiting to send');

    // Signal back: the check-in goes first, then the record, which is accepted.
    await page.unroute('**/api/floor-check-ins', blockCheckIns);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 60_000 });
    const body = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) }));
    expect((body.records || body.data || body).length).toBe(1);
  });
});

test.describe('admin', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  test('an admin checks a supervisor in with a reason (torn poster) and sees it in the day\'s list', async ({ page, request }) => {
    const s = await setupHospital(request, undefined, { floorCheckIn: true });
    await page.goto(`/${s.org.slug}/hk/admin-login`);
    await page.locator('#email').fill(s.adminEmail);
    await page.locator('#password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/admin-dashboard/);
    await page.goto(`/${s.org.slug}/hk/admin-settings`);
    await page.getByRole('link', { name: /See floor check-ins/ }).click();
    await expect(page).toHaveURL(/admin-floor-check-ins/);
    await expect(page.locator('#fcList')).toContainText('No check-ins on this day.');

    await page.locator('#fcSup').selectOption({ label: s.supName });
    await page.locator('#fcFloor').selectOption({ label: 'Main Building → Floor 2' });
    await page.locator('#fcSave').click();
    await expect(page.locator('#fcFormError')).toContainText('Give a reason');
    await page.locator('#fcReason').fill('Floor 2 poster torn');
    await page.locator('#fcSave').click();
    await expect(page.locator('.toast', { hasText: `${s.supName} checked in on Main Building → Floor 2` }).last()).toBeVisible();
    const row = page.locator('#fcList tr', { hasText: s.supName });
    await expect(row).toContainText('Main Building → Floor 2');
    await expect(row).toContainText('By admin');
    await expect(row).toContainText('E2E Admin: Floor 2 poster torn');
  });
});

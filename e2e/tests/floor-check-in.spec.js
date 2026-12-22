'use strict';

// Floor check-in, step 2 (owner decisions 2026-12-23): a supervisor scans the floor poster
// on the Scan screen and checks in on that floor. The first check-in of the day waits for
// the supervisor's own attendance (decision 5). New hospitals start with check-in on.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, todayIST } = require('./helpers');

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

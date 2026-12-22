'use strict';

// Floor check-in, step 6: with the hospital setting "Selfie when checking in on a floor" =
// "Every floor", the check-in button opens the front camera first; the selfie is stored
// with the check-in and shown on the admin's Floor check-ins list.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok, todayIST } = require('./helpers');

test.use({
  ...devices['Pixel 7'],
  permissions: ['camera'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }, // Chrome's moving test picture
  extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.22' },
});

test('selfie on every floor: the supervisor takes a selfie, then is checked in with it', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  const h = { headers: auth(s.admin) };
  const { confirmToken } = await ok(await request.post('/api/settings/confirm-password', { ...h, data: { password: PASSWORD } }));
  await ok(await request.put('/api/settings/supervisor.floorCheckInSelfie', { headers: { ...auth(s.admin), 'x-confirm-token': confirmToken }, data: { value: 'EVERY_FLOOR' } }));

  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  const supToken = await page.evaluate(() => localStorage.getItem('sup_token'));
  const me = await (await request.get(`/api/attendance/my-worker?date=${todayIST()}`, { headers: auth(supToken) })).json();
  await ok(await request.post('/api/attendance/admin-edit-full', { ...h, data: { workerId: me.worker.id, date: todayIST(), targetShift: 'GENERAL', status: 'PRESENT', editReason: 'e2e: supervisor present' } }));

  await page.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${s.floors[1].qrCode}`);
  await page.locator('#checkInSection').getByRole('button', { name: 'Take selfie & Check in on this floor' }).click();
  await expect(page.locator('#selfieBackdrop')).toHaveClass(/show/);
  await expect.poll(() => page.evaluate(() => document.getElementById('selfieVideo').videoWidth), { timeout: 15_000 }).toBeGreaterThan(0);
  await page.locator('#selfieCaptureBtn').click();
  await expect(page.locator('#checkInSection')).toContainText('✓ Checked in on Main Building → Floor 2 until');

  const { checkIns } = await ok(await request.get(`/api/floor-check-ins?date=${todayIST()}`, h));
  expect(checkIns).toHaveLength(1);
  expect(checkIns[0].photoUrl).toMatch(new RegExp(`^/images/uploads/${s.org.id}/`));
});

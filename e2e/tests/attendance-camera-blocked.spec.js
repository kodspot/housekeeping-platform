'use strict';

// Owner review 29 Dec 2026, issue 9 (BUGS.md Q4): attendance photos are live camera photos only.
// "Select Image" let a supervisor use an old picture from the phone's gallery. Scenario here: the
// phone's camera is blocked. The supervisor is told why, cannot pick a stored picture, and saves
// the worker's attendance with a written reason that the admin reads.
const { test, expect, devices } = require('@playwright/test');
const { auth, ok, setupHospital, todayIST } = require('./helpers');

test.use({ ...devices['Pixel 7'], permissions: [], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.62' } });

test('camera blocked: no stored picture, a written reason instead, shown to the admin', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'advanced' } }));
  const asha = s.workers[0];
  // What Chrome answers when the camera is blocked for the site (the test browser has no camera at all).
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });

  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  // The "start your shift" question needs the supervisor's own selfie: with the camera blocked, a reason.
  await expect(page.getByText('Start your shift now?')).toBeVisible();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#supCamHelp')).toContainText('camera is blocked');
  await page.getByRole('button', { name: 'No photo: give a reason' }).click();
  await page.locator('#_prmInput').fill('Lens cracked');
  await page.locator('#_prmYes').click();
  await expect(page.locator('.toast', { hasText: 'Punched IN' }).last()).toBeVisible();
  await page.locator('#wsList label', { hasText: asha.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  const row = page.locator(`#aw-${asha.id}`);
  await expect(row).toBeVisible();

  await row.getByRole('button', { name: 'Take Photo' }).click();
  await expect(page.locator('#supCamHelp')).toContainText('camera is blocked');
  await expect(page.locator('#supCamHelp')).toContainText('a stored picture cannot be used');
  await expect(page.locator('#supCamSnap')).toBeHidden();
  // The phone's own camera app may take it instead (requirement changed 31 Dec 2026: old phones whose camera does not open in the page).
  await expect(page.locator('input[type=file]'), 'only the camera, never the gallery').toHaveAttribute('capture', 'environment');
  await expect(page.getByRole('button', { name: "Use the phone's camera" })).toBeVisible();
  await expect(page.getByText('Select Image')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();

  await page.getByRole('button', { name: 'No photo: give a reason' }).click();
  await page.locator('#_prmInput').fill('Phone camera broken');
  await page.locator('#_prmYes').click();
  await expect(row.locator('.att-photo-btn')).toContainText('No photo: reason given');

  await page.getByRole('button', { name: 'Save Attendance' }).click();
  await page.locator('#_cfmYes').click();
  // Saved after the work shift began (the test shift starts at midnight): "When did they start
  // work?" is asked (owner 2026-12-30). Not shown in the first minutes after midnight.
  const justNow = page.getByRole('button', { name: 'They started just now' });
  if (await justNow.waitFor({ timeout: 4000 }).then(() => true, () => false)) await justNow.click();
  await expect(page.locator('#successView')).toBeVisible(); // the Save has answered
  await expect(page.locator('#successView')).toContainText('Attendance Saved');

  // The admin's daily list shows the reason where the photo would be.
  const daily = await ok(await request.get(`/api/attendance?date=${todayIST()}`, { headers: auth(s.admin) }));
  const saved = daily.records.find((r) => r.worker && r.worker.id === asha.id);
  expect(saved.status).toBe('PRESENT');
  expect(saved.photoUrl).toBeFalsy();
  expect(saved.note).toContain('No-selfie reason: Camera not working: Phone camera broken');
  // The supervisor's own attendance carries their reason too.
  const own = daily.records.find((r) => r.worker && r.worker.type === 'SUPERVISOR');
  expect(own.note).toContain('No-selfie reason: Camera not working: Lens cracked');
});

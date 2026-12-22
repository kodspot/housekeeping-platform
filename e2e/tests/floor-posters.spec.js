'use strict';

// Floor check-in, step 1 (owner OK 2026-12-23 on decision 2): the floor's attendance poster
// (/a/<floor code>) must work for supervisors in every attendance mode except "off".
// Before: the posters printed only in "advanced" mode, the Scan screen's scanner refused
// /a/ links (bug C6), and the poster opened by the phone camera dead-ended in basic/semi.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.20' } });

async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
}

test('the Scan screen accepts a floor poster link (C6)', async ({ page, request }) => {
  const s = await setupHospital(request); // attendance mode "semi"
  await signIn(page, s);
  // What the in-app scanner hands over when it reads a printed floor poster.
  await page.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${s.floors[1].qrCode}`);
  await expect(page.locator('#locationCard h3')).toHaveText('Floor 2');
});

test('a floor poster opened with the phone camera leads a supervisor on in semi mode', async ({ page, request }) => {
  const s = await setupHospital(request);
  const code = s.floors[1].qrCode;

  // Not signed in: told what the poster is for, not "Attendance Not Available".
  await page.goto(`/a/${code}`);
  await expect(page.getByText('Supervisor floor check-in')).toBeVisible();
  await expect(page.getByText('Attendance Not Available')).toHaveCount(0);

  // Signed in: one button to this floor in the supervisor panel.
  await signIn(page, s);
  await page.goto(`/a/${code}`);
  const go = page.getByRole('link', { name: /Open this floor/ });
  await expect(go).toHaveAttribute('href', `/${s.org.slug}/hk/supervisor-attendance?qr=${encodeURIComponent(code)}`);
});

test('admins can print floor posters in semi mode, titled for supervisors', async ({ page, request }) => {
  const s = await setupHospital(request);
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
  await page.goto(`/${s.org.slug}/hk/admin-qr-print`);
  await expect(page.locator('#attendanceSection')).toBeVisible();
  await expect(page.locator('#attendanceCount')).toHaveText('(2)');
  await expect(page.locator('#attendanceTitle')).toHaveValue('Supervisor floor check-in');
});

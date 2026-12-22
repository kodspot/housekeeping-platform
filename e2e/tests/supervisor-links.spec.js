'use strict';

// BUGS.md C10: a phone with a supervisor login but no saved hospital address was sent to
// one-part addresses (/supervisor-clean?qr=…, /supervisor-attendance?qr=…), which the server
// answers with 404 "Organization not found". The links must carry the hospital's address.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.24' } });

async function signInThenForgetAddress(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  await page.evaluate(() => localStorage.removeItem('orgSlug'));
}

test('room QR opened by a supervisor phone without the saved address reaches the cleaning screen', async ({ page, request }) => {
  const s = await setupHospital(request);
  await signInThenForgetAddress(page, s);
  await page.goto(`/s/${s.rooms[0].qrCode}`);
  await expect(page).toHaveURL(new RegExp(`/${s.org.slug}/hk/supervisor-clean`));
  await expect(page.locator('#locName')).toHaveText(s.rooms[0].name);
});

test('floor poster (advanced mode): the "Supervisor Panel" link carries the hospital address', async ({ page, request }) => {
  const s = await setupHospital(request);
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'advanced' } }));
  await signInThenForgetAddress(page, s);
  await page.goto(`/a/${s.floors[0].qrCode}`);
  await expect(page.locator('.sv-banner-btn')).toHaveAttribute('href', new RegExp(`^/${s.org.slug}/hk/supervisor-attendance\\?qr=`));
});

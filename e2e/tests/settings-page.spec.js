'use strict';

// The admin's Settings page (owner decision 2026-12-07): open it from the menu, change a
// setting (password asked once, then not again for 15 minutes), see who changed it, and
// restore the previous value from the history.
const { test, expect } = require('@playwright/test');
const { setupHospital } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.18' } });

test('an admin changes a setting with the password, sees the history and restores it', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true }); // as created: check-in on
  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);

  await page.locator('#topbar-nav').getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/admin-settings/);
  // A hospital created now starts with floor check-in on (hospitals from before keep it off).
  const row = page.locator('.st-row', { hasText: 'Floor check-in before cleaning' });
  await expect(row.locator('select')).toHaveValue('true');
  await expect(row.locator('.st-meta')).toContainText('Starting value for new hospitals');
  await expect(page.locator('.st-row', { hasText: 'Selfie when checking in' }).locator('.st-meta')).toContainText('Default');

  // Change: before -> after, password asked; a wrong password is refused.
  await row.locator('select').selectOption('false');
  await expect(page.locator('#stChange')).toContainText('On → Off');
  await page.locator('#stPassword').fill('wrong-password');
  await page.locator('#stSave').click();
  await expect(page.locator('#stModalError')).toContainText('Password is incorrect');
  await page.locator('#stPassword').fill(s.password);
  await page.locator('#stSave').click();
  await expect(page.locator('.toast', { hasText: 'Setting saved' }).last()).toBeVisible();
  await expect(row.locator('select')).toHaveValue('false');
  await expect(row.locator('.st-meta')).toContainText('Changed by E2E Admin');

  // A second change within 15 minutes does not ask for the password again.
  const selfie = page.locator('.st-row', { hasText: 'Selfie when checking in on a floor' });
  await selfie.locator('select').selectOption('EVERY_FLOOR');
  await expect(page.locator('#stPwWrap')).toBeHidden();
  await page.locator('#stSave').click();
  await expect(selfie.locator('.st-meta')).toContainText('Changed by E2E Admin');
  await expect(selfie.locator('select')).toHaveValue('EVERY_FLOOR');

  // Cancel leaves the setting as it was.
  await row.locator('select').selectOption('true');
  await page.locator('#stCancel').click();
  await expect(row.locator('select')).toHaveValue('false');

  // History, then restore the previous value.
  await row.getByRole('button', { name: 'History' }).click();
  await expect(row.locator('.st-hist')).toContainText('E2E Admin: On → Off');
  await row.getByRole('button', { name: 'Restore On' }).click();
  await expect(page.locator('#stChange')).toContainText('Off → On');
  await page.locator('#stSave').click();
  await expect(row.locator('select')).toHaveValue('true');
  expect(pageErrors).toEqual([]);
});

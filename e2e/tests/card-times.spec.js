'use strict';

// Owner 31 Dec 2026: start and finish on each person's card with a simple way to correct a wrong
// time (the admin sees who and when), and "Clock out all" that does not send home the people
// whose own work shift is still running. The phone's clock is set to noon, so that the test
// means the same at any hour; the server keeps its own.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.1.71' } });

test('a wrong start is corrected on the card; clock out all asks who finishes now; the admin sees the change', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);
  const [asha, ravi] = s.workers;
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  await page.clock.setFixedTime(new Date(`${today}T12:00:00+05:30`));

  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  await page.locator('#manualCode').fill(s.floors[0].qrCode);
  await page.getByRole('button', { name: 'Look Up' }).click();
  await page.getByRole('link', { name: "Workers' attendance" }).click();
  await page.locator('#_cfmNo').click(); // "Start your shift now?"
  for (const w of [asha, ravi]) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  await expect(page.locator('#workerModal')).toBeHidden();
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  for (const w of [asha, ravi]) { // no camera in this test: a reason for each
    await expect(page.getByText('No selfie captured for ' + w.name)).toBeVisible();
    await page.locator('#_prmInput').fill('no camera in test');
    await page.locator('#_prmYes').click();
  }
  await page.locator('#_cfmYes').click();
  await page.getByRole('button', { name: 'They started just now' }).click();
  await expect(page.locator('#successView')).toContainText('Attendance Saved');
  await page.getByRole('button', { name: 'Continue' }).click();
  const card = page.locator(`#aw-${asha.id}`);
  await expect(card).toContainText('at work');

  await card.getByRole('button', { name: 'Correct' }).click();
  await page.locator('input[data-w="start"]').fill('00:00');
  await page.getByRole('button', { name: 'Save with these times' }).click();
  await expect(page.getByText('Please give a reason')).toBeVisible();
  await page.locator('#_stWhy').fill('came before me');
  await page.getByRole('button', { name: 'Save with these times' }).click();
  await expect(card).toContainText('Start 12:00am');
  await expect(card).toContainText(`Corrected by ${s.supName}`);

  // Both work until 11:59 pm: nobody is ticked. One leaves early.
  await page.getByRole('button', { name: 'Clock out all' }).click();
  const sheet = page.locator('.modal-overlay.show', { hasText: 'Who finishes now?' });
  await expect(sheet.locator('input[data-w]:checked')).toHaveCount(0);
  await expect(sheet.locator('label', { hasText: asha.name })).toContainText('until 11:59pm');
  await sheet.locator(`input[data-w="${asha.id}"]`).check();
  await sheet.getByPlaceholder('Reason for leaving early').fill('went home ill');
  await sheet.getByRole('button', { name: 'Clock out 1 person' }).click();
  await expect(card).toContainText('Finish');
  await expect(page.locator(`#aw-${ravi.id}`)).toContainText('at work');

  const admin = await (await browser.newContext({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.1.72' } })).newPage();
  await admin.goto(`/${s.org.slug}/hk/admin-login`);
  await admin.locator('#email').fill(s.adminEmail);
  await admin.locator('#password').fill(PASSWORD);
  await admin.getByRole('button', { name: 'Sign In' }).click();
  await expect(admin).toHaveURL(/admin-dashboard/);
  await admin.goto(`/${s.org.slug}/hk/admin-attendance`);
  await expect(admin.locator('tr', { hasText: asha.name })).toContainText(`corrected by ${s.supName}`);
  await expect(admin.locator('tr', { hasText: asha.name })).toContainText('came before me');
});

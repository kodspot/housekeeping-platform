'use strict';

// Plan P1 (bug U5): on a phone with full memory, Android may close Chrome while the camera
// app is open; back from the camera the cleaning screen reloads. The photos already taken,
// the ticked workers, the round and the notes are kept on the phone (IndexedDB) and come
// back. After the record is saved, the room starts empty again.
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, cameraPhoto, PASSWORD } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.14' } });

test('the cleaning form comes back after Chrome reloads the page', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request);
  const files = [];
  for (const n of ['IMG_301.jpg', 'IMG_302.jpg']) {
    const p = await cameraPhoto(n); const f = testInfo.outputPath(n); fs.writeFileSync(f, p.buffer); files.push(f);
  }
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);

  const room = s.rooms[0];
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name);
  await page.locator('.cs-wrap:has(#shift) .cs-trigger').click();
  await page.locator('.cs-option', { hasText: 'General' }).click();
  await page.locator('#photoInput').setInputFiles(files);
  await expect(page.locator('#photoCount')).toHaveText('2', { timeout: 30_000 });
  await page.locator('#workerList label', { hasText: s.workers[1].name }).locator('input').check();
  await page.locator('#notes').fill('Basin stain treated');
  await page.waitForTimeout(1000); // saving on the phone is a moment behind the last change

  await page.reload(); // what the supervisor sees after Android closed Chrome
  await expect(page.locator('#photoCount')).toHaveText('2', { timeout: 30_000 });
  await expect(page.locator('#photoThumbs img')).toHaveCount(2);
  await expect(page.locator('#workerList label', { hasText: s.workers[1].name }).locator('input')).toBeChecked();
  await expect(page.locator('#notes')).toHaveValue('Basin stain treated');
  await expect(page.locator('#shift')).toHaveValue('GENERAL');
  await expect(page.locator('.toast', { hasText: 'Restored' }).last()).toBeVisible();

  // Saved: the room starts empty next time.
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name);
  await expect(page.locator('#workerList input[name=workers]').first()).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page.locator('#photoCount')).toHaveText('0');
  await expect(page.locator('#notes')).toHaveValue('');
});

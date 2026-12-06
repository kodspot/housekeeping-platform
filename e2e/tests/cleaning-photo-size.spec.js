'use strict';

// F1: cleaning photos were uploaded exactly as the phone's camera made them (3-4 MB each,
// up to 5 per room), although the server keeps only an 800 px copy. On a weak network that
// is 15-20 MB per room. The phone now shrinks each photo first (the same 1280 px method the
// attendance photos already use). This test uses camera-size photos, one of them taken with
// the phone held upright (EXIF rotation), and checks the upload is small, the photos arrive,
// and none ends up sideways.
const { test, expect, devices } = require('@playwright/test');
const { auth, ok, setupHospital, sharp, trackUploads, cameraPhoto, photo } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.6' } });

test('camera-size cleaning photos are shrunk on the phone before upload', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);
  const room = s.rooms[0];
  const landscape = await cameraPhoto('IMG_0001.jpg');
  const upright = await cameraPhoto('IMG_0002.jpg', 6); // phone held upright
  const originalKb = Math.round((landscape.buffer.length + upright.buffer.length) / 1024);
  expect(originalKb, 'test photos are camera-size').toBeGreaterThan(3000);

  let uploadedBytes = 0;
  await trackUploads(page, (url, bytes) => { if (url.endsWith('/cleaning-records')) uploadedBytes += bytes; });
  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });

  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);

  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name);
  await page.locator('.cs-wrap:has(#shift) .cs-trigger').click();
  await page.locator('.cs-option', { hasText: 'General' }).click();
  await page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input').check();
  // A wrong photo first, removed again: the other two keep correctly numbered remove buttons.
  await page.locator('#photoInput').setInputFiles([await photo('wrong room'), landscape, upright]);
  await expect(page.locator('#photoCount')).toHaveText('3', { timeout: 30_000 });
  await page.locator('#photoThumbs .photo-thumb').first().locator('button').click();
  await expect(page.locator('#photoCount')).toHaveText('2');
  await expect(page.locator('#photoThumbs .photo-thumb button')).toHaveCount(2);
  expect(await page.locator('#photoThumbs .photo-thumb button').evaluateAll((b) => b.map((x) => x.getAttribute('onclick'))))
    .toEqual(['removePhoto(0)', 'removePhoto(1)']);

  const upload = page.waitForRequest((r) => r.url().endsWith('/api/cleaning-records') && r.method() === 'POST');
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  const req = await upload;
  const res = await req.response();
  expect(res.ok(), 'cleaning record accepted').toBe(true);
  await expect(page.locator('#successDetails')).toContainText('Photos uploaded: 2 of 2');

  const uploadedKb = Math.round(uploadedBytes / 1024);
  console.log(`Cleaning upload: ${originalKb} KB of camera photos sent as ${uploadedKb} KB`);
  expect(uploadedKb, 'the upload was measured').toBeGreaterThan(0);
  // The test photos are noise, the hardest case for JPEG (about 530 KB each after shrinking);
  // real photos come out smaller. At least five times smaller than the camera files.
  expect(uploadedKb, 'upload size for two camera photos (KB)').toBeLessThan(originalKb / 5);

  // The stored photos: both there, and the upright one still upright.
  const body = await res.json();
  const recordId = body.id || (body.record && body.record.id);
  const record = await ok(await request.get(`/api/cleaning-records/${recordId}`, { headers: auth(s.admin) }));
  const shapes = [];
  for (const image of record.images) {
    const file = await request.get(`/api${image.imageUrl}?token=${s.admin}`);
    expect(file.ok()).toBe(true);
    const meta = await sharp(await file.body()).metadata();
    shapes.push(meta.height > meta.width ? 'upright' : 'landscape');
  }
  expect(shapes.sort()).toEqual(['landscape', 'upright']);
  expect(pageErrors).toEqual([]);
});

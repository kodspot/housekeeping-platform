'use strict';

// Bug D1: a visitor scans a room's QR sticker, reports a problem and attaches a photo. The
// public page deliberately does not load the shared app.js (it stays light), but its photo
// check called App.getImageUploadLimitBytes, so picking a photo threw an error and the photo
// was never sent. The complaint arrived without its photo.
const { test, expect } = require('@playwright/test');
const { auth, ok, photo, setupHospital, trackUploads, cameraPhoto } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.5' } });

test('a visitor complaint from the room QR keeps its photo', async ({ page, request }) => {
  const s = await setupHospital(request);
  const room = s.rooms[0];
  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });

  await page.goto(`/s/${room.qrCode}`);
  await page.locator('.issue-opt[data-issue="OTHER"]').click();
  const picture = await photo('Leaking tap');
  await page.locator('#photoInput').setInputFiles({ name: picture.name, mimeType: picture.mimeType, buffer: picture.buffer });

  const sent = page.waitForResponse((r) => r.url().endsWith('/api/public/complaint') && r.request().method() === 'POST');
  await page.locator('#submitBtn').click();
  const res = await sent;
  expect(res.ok(), 'complaint accepted').toBe(true);
  const { ticket } = await res.json();

  expect(pageErrors, 'errors on the public page').toEqual([]);
  const saved = await ok(await request.get(`/api/tickets/${ticket.id}`, { headers: auth(s.admin) }));
  const photos = [...(saved.imageUrls || []), ...(saved.imageUrl ? [saved.imageUrl] : [])];
  expect(new Set(photos).size, 'photos stored with the complaint').toBe(1);
});

// F1: a visitor's camera photo (3-4 MB) is shrunk on the phone before it is sent.
test('a camera-size complaint photo is shrunk before upload', async ({ page, request }) => {
  const s = await setupHospital(request);
  const picture = await cameraPhoto('IMG_0003.jpg');
  const originalKb = Math.round(picture.buffer.length / 1024);
  let uploadedBytes = 0;
  await trackUploads(page, (url, bytes) => { if (url.endsWith('/api/public/complaint')) uploadedBytes += bytes; });

  await page.goto(`/s/${s.rooms[1].qrCode}`);
  await page.locator('.issue-opt[data-issue="OTHER"]').click();
  await page.locator('#photoInput').setInputFiles(picture);
  const sent = page.waitForResponse((r) => r.url().endsWith('/api/public/complaint') && r.request().method() === 'POST');
  await page.locator('#submitBtn').click();
  const res = await sent;
  expect(res.ok(), 'complaint accepted').toBe(true);
  const { ticket } = await res.json();

  const uploadedKb = Math.round(uploadedBytes / 1024);
  console.log(`Complaint upload: ${originalKb} KB camera photo sent as ${uploadedKb} KB`);
  expect(uploadedKb, 'the upload was measured').toBeGreaterThan(0);
  expect(uploadedKb, 'upload size (KB)').toBeLessThan(originalKb / 5);
  const saved = await ok(await request.get(`/api/tickets/${ticket.id}`, { headers: auth(s.admin) }));
  expect((saved.imageUrls || []).length, 'photo stored with the complaint').toBe(1);
});

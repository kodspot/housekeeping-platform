'use strict';

// Bug D1: a visitor scans a room's QR sticker, reports a problem and attaches a photo. The
// public page deliberately does not load the shared app.js (it stays light), but its photo
// check called App.getImageUploadLimitBytes, so picking a photo threw an error and the photo
// was never sent. The complaint arrived without its photo.
const { test, expect } = require('@playwright/test');
const { auth, ok, photo, setupHospital } = require('./helpers');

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

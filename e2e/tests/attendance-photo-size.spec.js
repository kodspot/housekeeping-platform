'use strict';

// Worker QR attendance (/a/<room code>): the photo is taken from the live camera and the
// server keeps only an 800 px copy (lib/r2.js). The page asks for 640x480, but a phone may
// give more; the phone then sends at most 800 px, so it does not cost the worker extra upload (owner OK
// 2026-12-07; same size as the cleaning photos).
const os = require('node:os');
const path = require('node:path');
const { test, expect, devices } = require('@playwright/test');
const { auth, ok, setupHospital, writeCameraFeed } = require('./helpers');

const CAMERA_FEED = path.join(os.tmpdir(), 'hk-e2e-camera-1280.y4m');

test.use({
  ...devices['Pixel 7'],
  permissions: ['camera'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${CAMERA_FEED}`] },
  extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.10' },
});

test('worker QR attendance sends a photo of at most 800 px', async ({ page, request }) => {
  const s = await setupHospital(request);
  // Worker QR attendance runs only in the "advanced" attendance mode (set by the super admin).
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'advanced' } }));
  await writeCameraFeed(CAMERA_FEED, 'camera', 1280, 960);
  // The page asks the camera for 640x480; some phones ignore that and give their full size.
  // That phone is imitated here by dropping the size request. Also records the photo sent.
  await page.addInitScript(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => real({ ...c, video: { facingMode: 'user', width: 1280, height: 960 } });
    const realFetch = window.fetch;
    window.fetch = function (input, init) {
      const body = init && init.body;
      if (body instanceof FormData && body.get('photo') instanceof Blob) {
        createImageBitmap(body.get('photo')).then((b) => { window.__sentPhoto = { width: b.width, height: b.height }; });
      }
      return realFetch.apply(this, arguments);
    };
  });

  await page.goto(`/a/${s.rooms[0].qrCode}`);
  await page.locator('#attWorkerList').getByText(s.workers[0].name).click();
  await page.waitForFunction(() => document.getElementById('attVideo').videoWidth > 0);
  expect(await page.locator('#attVideo').evaluate((v) => v.videoWidth), 'this phone gives a 1280 px picture').toBe(1280);
  await page.locator('#attSnapBtn').click();
  await expect(page.locator('#attSubmitBtn')).toBeEnabled();
  await page.locator('#attSubmitBtn').click();
  await page.waitForFunction(() => window.__sentPhoto);
  const sent = await page.evaluate(() => window.__sentPhoto);
  console.log('Attendance photo sent:', JSON.stringify(sent));
  expect(Math.max(sent.width, sent.height)).toBeLessThanOrEqual(800);
});

test('a supervisor\'s own selfie on the Scan screen is sent at most 800 px', async ({ page, request }) => {
  const s = await setupHospital(request);
  await writeCameraFeed(CAMERA_FEED, 'camera', 1280, 960);
  await page.addInitScript(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => real({ ...c, video: { facingMode: 'user', width: 1280, height: 960 } });
    const realFetch = window.fetch;
    window.fetch = function (input, init) {
      const body = init && init.body;
      if (body instanceof FormData && body.get('photo') instanceof Blob) {
        createImageBitmap(body.get('photo')).then((b) => { window.__sentPhoto = { width: b.width, height: b.height }; });
      }
      return realFetch.apply(this, arguments);
    };
  });
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  await page.evaluate((code) => window.lookupCode(code), s.rooms[0].qrCode);
  await expect(page.locator('#attMarkBtn')).toBeEnabled();
  await page.locator('#attMarkBtn').click();
  await page.waitForFunction(() => document.getElementById('selfieVideo').videoWidth > 0);
  expect(await page.locator('#selfieVideo').evaluate((v) => v.videoWidth), 'this phone gives a 1280 px picture').toBe(1280);
  await page.locator('#selfieCaptureBtn').click();
  await page.waitForFunction(() => window.__sentPhoto, null, { timeout: 30_000 });
  const sent = await page.evaluate(() => window.__sentPhoto);
  console.log('Supervisor selfie sent:', JSON.stringify(sent));
  expect(Math.max(sent.width, sent.height)).toBeLessThanOrEqual(800);
});

'use strict';

// One room in the phone and network situations supervisors really have (owner request
// 2026-12-07): the supervisor must see "Saved" at once everywhere, the record must reach
// the office, exactly once, even on a very weak signal. Old phone = CPU 6 times slower.
// Networks are Chrome DevTools-style settings: 4G, Slow 3G, and a very weak 2G-like signal.
// No network at all, reloads and lost answers: phone-outbox.spec.js. Old phone on 3G with
// memory limits: old-phone.spec.js. Real Android memory: android-phone.spec.js.
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, cameraPhoto, auth, ok, PASSWORD } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.16' } });

const NETWORKS = {
  '4G': { latency: 40, down: 9e6, up: 3e6 },
  'Slow 3G': { latency: 400, down: 400e3, up: 400e3 },
  'very weak signal (2G)': { latency: 800, down: 150e3, up: 100e3 },
};

// [phone, CPU slowdown, network, photos, limit for "Saved" (ms), limit for "Sent" (ms)]
// "Sent" limits are about 1.5 times the times measured on 2026-12-07 (3.3 s, 19 s, 20 s, 45 s
// waits at 800 px); "Saved" is what the supervisor waits for.
const SITUATIONS = [
  ['good phone', 1, '4G', 5, 1500, 8_000],
  ['good phone', 1, 'Slow 3G', 5, 1500, 35_000],
  ['old phone', 6, 'Slow 3G', 5, 3000, 40_000],
  ['good phone', 1, 'very weak signal (2G)', 3, 1500, 75_000],
];

for (const [phone, cpu, network, n, savedLimit, sentLimit] of SITUATIONS) {
  test(`${phone} on ${network}, ${n} photos: "Saved" at once, sent once`, async ({ page, request }, testInfo) => {
    test.setTimeout(240_000);
    const s = await setupHospital(request);
    const files = [];
    for (let i = 1; i <= n; i++) {
      const p = await cameraPhoto(`IMG_50${i}.jpg`); const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer); files.push(f);
    }
    await page.goto(`/${s.org.slug}/hk/supervisor-login`);
    await page.locator('#email').fill(s.supEmail);
    await page.locator('#password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/supervisor-scan/);

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
    await cdp.send('Network.enable');
    const net = NETWORKS[network];
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: net.latency, downloadThroughput: net.down / 8, uploadThroughput: net.up / 8 });

    const room = s.rooms[0];
    await page.goto(`/s/${room.qrCode}`);
    await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 90_000 });
    await page.locator('.cs-wrap:has(#shift) .cs-trigger').click();
    await page.locator('.cs-option', { hasText: 'General' }).click();
    await page.locator('#photoInput').setInputFiles(files);
    await expect(page.locator('#photoCount')).toHaveText(String(n), { timeout: 90_000 });
    const w = page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input');
    await w.check(); await expect(w).toBeChecked();

    await page.locator('#submitBtn').click();
    const t0 = Date.now();
    await page.locator('#_cfmYes').click();
    await expect(page.locator('#successView .success-title')).toHaveText('Cleaning Saved!', { timeout: 30_000 });
    const savedMs = Date.now() - t0;
    await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 180_000 });
    const sentMs = Date.now() - t0;
    console.log(`${phone} | ${network} | ${n} photos | "Saved" ${savedMs} ms | sent ${(sentMs / 1000).toFixed(1)} s`);

    const list = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) }));
    expect((list.records || list.data || list).length, 'one record saved').toBe(1);
    expect.soft(savedMs, 'supervisor waits for "Saved" (ms)').toBeLessThanOrEqual(savedLimit);
    expect.soft(sentMs, 'record reaches the office (ms)').toBeLessThanOrEqual(sentLimit);
  });
}

'use strict';

// The phone outbox (js/outbox.js, plan P2): Submit saves the record on the phone and it is
// sent in the background, so a bad network, the next room or a reload by Android does not
// lose it (bugs D6, U5), and it is saved exactly once. Every case checks the hospital's
// real records through the admin API.
//
// The network is cut for the app's API only (page.route), and the service worker is
// blocked so that cut covers every request (Playwright's setOffline misses
// service-worker requests).
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, cameraPhoto, auth, ok, PASSWORD, pickRound } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.12' }, serviceWorkers: 'block' });

const cutNetwork = (page) => page.route('**/api/**', (r) => r.abort('internetdisconnected'));
const restoreNetwork = (page) => page.unroute('**/api/**');

async function photos(testInfo, n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const p = await cameraPhoto(`IMG_10${i}.jpg`);
    const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer); out.push(f);
  }
  return out;
}

async function signIn(page, s, email = s.supEmail) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
}

async function fillRoom(page, s, room, files) {
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name, { timeout: 60_000 });
  await pickRound(page, 'General');
  await page.locator('#photoInput').setInputFiles(files);
  await expect(page.locator('#photoCount')).toHaveText(String(files.length), { timeout: 60_000 });
  const w = page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input');
  await w.check(); await expect(w).toBeChecked();
}

async function submit(page) {
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
}

async function records(request, s, room) {
  const body = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) }));
  return body.records || body.data || body;
}

async function waitForRecords(request, s, room, n) {
  await expect.poll(async () => (await records(request, s, room)).length, { timeout: 60_000, intervals: [1000] }).toBe(n);
  await new Promise((r) => setTimeout(r, 3000)); // and no second copy arrives later
  expect((await records(request, s, room)).length).toBe(n);
}

test('good phone on 4G: "Saved" at once, then sent, one record', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 3);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  await page.locator('#submitBtn').click();
  const t0 = Date.now();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
  const savedMs = Date.now() - t0;
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  await expect(page.locator('#successDetails')).toContainText('Photos uploaded: 3 of 3');
  console.log(`"Saved" shown ${savedMs} ms after confirming`);
  expect(savedMs, 'the supervisor sees "Saved" at once (ms)').toBeLessThan(1500);
  await waitForRecords(request, s, s.rooms[0], 1);
});

test('no network: saved on the phone, supervisor goes to the next room, sent when the network is back', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 3);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  await cutNetwork(page);
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('No network');
  await page.locator('#scanNextLink').click(); // the scan page itself is not an API call
  await expect(page.locator('#outboxBadge')).toContainText('1 room waiting to send');
  await restoreNetwork(page);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  await waitForRecords(request, s, s.rooms[0], 1);
});

// The outbox sends the oldest record first and stops at the first network failure. The newer
// room's screen must still say it is waiting, not "Sending…" until the network returns.
test('no network, two rooms: the second room also says "No network", and both are sent once later', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await signIn(page, s);
  const blockUpload = (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue());
  await page.route('**/api/cleaning-records', blockUpload); // look-ups still load; sending fails
  await fillRoom(page, s, s.rooms[0], files);
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('No network');
  await fillRoom(page, s, s.rooms[1], files);
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('No network', { timeout: 15_000 });
  await page.unroute('**/api/cleaning-records', blockUpload);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitForRecords(request, s, s.rooms[0], 1);
  await waitForRecords(request, s, s.rooms[1], 1);
});

test('no network, then Android closes Chrome (page reloaded): still sent once', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 3);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  await cutNetwork(page);
  await submit(page);
  await page.reload();
  await expect(page.locator('#outboxBadge')).toContainText('waiting to send');
  await restoreNetwork(page);
  await page.reload(); // opening the app again sends what is waiting
  await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  await waitForRecords(request, s, s.rooms[0], 1);
});

test('weak signal: the upload breaks once and is retried by itself', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 3);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  let breaks = 1;
  await page.route('**/api/cleaning-records', (r) => (r.request().method() === 'POST' && breaks-- > 0 ? r.abort('connectionreset') : r.continue()));
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  await waitForRecords(request, s, s.rooms[0], 1);
});

test('the server saved it but the answer was lost: the retry does not make a second record', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 3);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  let lose = 1;
  await page.route('**/api/cleaning-records', async (r) => {
    if (r.request().method() !== 'POST' || lose-- <= 0) return r.continue();
    await r.fetch(); // reaches the server and is saved...
    return r.abort('connectionreset'); // ...but the phone never hears back
  });
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  await waitForRecords(request, s, s.rooms[0], 1);
});

test('a record waiting on a shared phone is sent only under the supervisor who made it', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 2);
  const h = { headers: auth(s.admin) };
  const otherEmail = `sup2-${s.run}@example.invalid`;
  await ok(await request.post('/api/supervisors', { ...h, data: { name: `Second ${s.run}`, email: otherEmail, password: PASSWORD } }));
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  // Only the cleaning upload is cut, so signing out and in still works.
  const blockUpload = (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue());
  await page.route('**/api/cleaning-records', blockUpload);
  await submit(page);
  await page.evaluate(() => { localStorage.removeItem('sup_token'); localStorage.removeItem('sup_user'); }); // signed out
  await signIn(page, s, otherEmail);
  await page.unroute('**/api/cleaning-records', blockUpload); // network fine while the second supervisor works
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(8000);
  await expect(page.locator('#outboxBadge')).toHaveCount(0); // not shown to the second supervisor
  expect((await records(request, s, s.rooms[0])).length, 'not sent under the second supervisor').toBe(0);
  await page.evaluate(() => { localStorage.removeItem('sup_token'); localStorage.removeItem('sup_user'); });
  await signIn(page, s);
  await waitForRecords(request, s, s.rooms[0], 1);
  expect((await records(request, s, s.rooms[0]))[0].supervisor.name).toBe(s.supName);
});

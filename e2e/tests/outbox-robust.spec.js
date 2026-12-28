'use strict';

// The phone outbox when the phone or the network misbehaves (master plan M50, M22, M54):
// a 200 answer that is not the app's, a phone that cannot store the record, old drafts.
// Same set-up as phone-outbox.spec.js: the service worker is blocked so page.route sees
// every request, and the hospital's real records are read through the admin API.
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, cameraPhoto, auth, ok, PASSWORD, pickRound } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.14' }, serviceWorkers: 'block' });

async function photos(testInfo, n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const p = await cameraPhoto(`IMG_20${i}.jpg`);
    const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer); out.push(f);
  }
  return out;
}

async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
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

async function records(request, s, room) {
  const body = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) }));
  return body.records || body.data || body;
}

async function waitForRecords(request, s, room, n) {
  await expect.poll(async () => (await records(request, s, room)).length, { timeout: 60_000, intervals: [1000] }).toBe(n);
  await new Promise((r) => setTimeout(r, 3000)); // and no second copy arrives later
  expect((await records(request, s, room)).length).toBe(n);
}

// M50: a hospital Wi-Fi sign-in page (or a proxy) can answer 200 with its own web page.
// The outbox took any 200 as "the server has it" and deleted the record from the phone.
test('a Wi-Fi sign-in page answering 200 does not make the phone drop the room', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 2);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  let portal = true;
  await page.route('**/api/cleaning-records', (r) => (r.request().method() === 'POST' && portal
    ? r.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Sign in to Hospital Guest Wi-Fi</body></html>' })
    : r.continue()));
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
  await expect(page.locator('#sendStatus')).toContainText('No network', { timeout: 15_000 });
  await expect(page.locator('#outboxBadge')).toContainText('1 room waiting to send');
  expect((await records(request, s, s.rooms[0])).length, 'nothing reached the server').toBe(0);
  portal = false; // signed in to the Wi-Fi: the real server answers now
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  await expect(page.locator('#outboxBadge')).toHaveCount(0);
  await waitForRecords(request, s, s.rooms[0], 1);
});

// The server's real answers still count as sent, for every kind the outbox carries: a
// cleaning record (above and in phone-outbox.spec.js), a floor check-in, "Room empty" and
// "Patient is here now".
test('the app\'s own answers for check-ins and room marks still count as sent', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true, vacantRooms: true });
  await ok(await request.put(`/api/locations/${s.rooms[0].id}/schedule`, { headers: auth(s.admin), data: { frequency: 'ONCE_DAILY', shifts: ['GENERAL'] } }));
  await signIn(page, s);
  const p = await cameraPhoto('IMG_empty.jpg');
  const sent = await page.evaluate(async ({ floorId, roomId, photo }) => {
    const done = [];
    window.addEventListener('outbox:sent', (e) => done.push(e.detail.kind));
    const failed = [];
    window.addEventListener('outbox:failed', (e) => failed.push(e.detail.error));
    const blob = new Blob([new Uint8Array(photo)], { type: 'image/jpeg' });
    await Outbox.add({ kind: 'checkin', locationId: floorId, locationName: 'Floor 1', submittedAt: Date.now() - 2000 });
    await Outbox.add({ kind: 'vacant', locationId: roomId, locationName: 'Ward 101', photos: [blob], submittedAt: Date.now() - 1000 });
    await Outbox.add({ kind: 'occupied', locationId: roomId, locationName: 'Ward 101', submittedAt: Date.now() });
    // A record added while another is being sent waits for the next send (a page opening,
    // the network coming back); ask for it here.
    for (let i = 0; i < 300 && done.length + failed.length < 3; i++) { await new Promise((r) => setTimeout(r, 100)); Outbox.sendNow(); }
    return { done, failed, left: (await Outbox.all()).length };
  }, { floorId: s.floors[0].id, roomId: s.rooms[0].id, photo: [...p.buffer] });
  expect(sent).toEqual({ done: ['checkin', 'vacant', 'occupied'], failed: [], left: 0 });
  const { vacancies } = await ok(await request.get('/api/room-vacancies?state=all', { headers: auth(s.admin) }));
  expect(vacancies.length, 'the room was marked empty, then occupied').toBe(1);
  expect(vacancies[0].occupiedAt).toBeTruthy();
});

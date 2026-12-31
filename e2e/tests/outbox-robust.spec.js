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
    for (let i = 0; i < 300 && done.length + failed.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
    return { done, failed, left: (await Outbox.all()).length };
  }, { floorId: s.floors[0].id, roomId: s.rooms[0].id, photo: [...p.buffer] });
  expect(sent).toEqual({ done: ['checkin', 'vacant', 'occupied'], failed: [], left: 0 });
  const { vacancies } = await ok(await request.get('/api/room-vacancies?state=all', { headers: auth(s.admin) }));
  expect(vacancies.length, 'the room was marked empty, then occupied').toBe(1);
  expect(vacancies[0].occupiedAt).toBeTruthy();
});

// M22: when the phone cannot store the record (storage full, or blocked), the screen used to
// fall back to an in-memory queue that sent no clientRef or press time, said "queued and will
// sync automatically", and lost the record when the supervisor left the page. Now it is sent
// once, directly, with one clientRef and press time for this form; when that fails the
// screen says plainly it is NOT saved and keeps the form for another try.
const noPhoneStorage = (page) => page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true }));
const sentFields = (req) => {
  const body = (req.postDataBuffer() || Buffer.alloc(0)).toString('latin1');
  const field = (name) => (new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(body) || [])[1];
  return { clientRef: field('clientRef'), submittedAt: field('submittedAt'), sentAt: field('sentAt') };
};

test('phone storage full: sent directly with a clientRef; a failed send says "not saved" and keeps the form', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 2);
  await noPhoneStorage(page);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  const tries = [];
  let mode = 'no-network';
  await page.route('**/api/cleaning-records', (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    tries.push(sentFields(r.request()));
    if (mode === 'no-network') return r.abort('internetdisconnected');
    if (mode === 'portal') return r.fulfill({ status: 200, contentType: 'text/html', body: '<html>Sign in to Wi-Fi</html>' });
    return r.continue();
  });
  const submit = async () => { await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click(); };

  await submit();
  await expect(page.locator('#formError')).toContainText('NOT saved');
  await expect(page.locator('#formError')).not.toContainText(/queued|automatically/i);
  await expect(page.locator('#formView')).toBeVisible();
  await expect(page.locator('#submitBtn')).toBeEnabled();
  await expect(page.locator('#photoCount')).toHaveText('2');

  mode = 'portal'; // a Wi-Fi sign-in page answering 200 is not the app saying "saved"
  await submit();
  await expect(page.locator('#formError')).toContainText('NOT saved');
  await expect(page.locator('#formView')).toBeVisible();

  mode = 'real';
  await submit();
  await expect(page.locator('#successView')).toContainText('Cleaning Submitted!', { timeout: 30_000 });
  await waitForRecords(request, s, s.rooms[0], 1);
  expect(tries.length).toBe(3);
  expect(tries[0].clientRef, 'sent with a clientRef').toMatch(/^[A-Za-z0-9-]{10,64}$/);
  expect(tries.map((t) => t.clientRef), 'the same clientRef every time').toEqual([tries[0].clientRef, tries[0].clientRef, tries[0].clientRef]);
  expect(tries.map((t) => t.submittedAt), 'the time Submit was first pressed').toEqual([tries[0].submittedAt, tries[0].submittedAt, tries[0].submittedAt]);
  expect(Number(tries[2].sentAt)).toBeGreaterThanOrEqual(Number(tries[2].submittedAt));
});

test('phone storage full, the server saved it but the answer was lost: Submit again does not make a second record', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await noPhoneStorage(page);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  let lose = 1;
  await page.route('**/api/cleaning-records', async (r) => {
    if (r.request().method() !== 'POST' || lose-- <= 0) return r.continue();
    await r.fetch(); // reaches the server and is saved...
    return r.abort('connectionreset'); // ...but the phone never hears back
  });
  await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click();
  await expect(page.locator('#formError')).toContainText('NOT saved');
  await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Submitted!', { timeout: 30_000 });
  await waitForRecords(request, s, s.rooms[0], 1);
});

test('phone storage full, the answer was lost, then the phone can store again: the outbox keeps the same clientRef', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await signIn(page, s);
  await fillRoom(page, s, s.rooms[0], files);
  await page.evaluate(() => { // storage fails for the first press only
    const add = Outbox.add; let fail = 1;
    Outbox.add = function () { return fail-- > 0 ? Promise.reject(new Error('QuotaExceededError')) : add.apply(this, arguments); };
  });
  const tries = []; let lose = 1;
  await page.route('**/api/cleaning-records', async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    tries.push(sentFields(r.request()));
    if (lose-- <= 0) return r.continue();
    await r.fetch(); // saved on the server, answer lost
    return r.abort('connectionreset');
  });
  await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click();
  await expect(page.locator('#formError')).toContainText('NOT saved');
  await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click(); // now kept on the phone
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  expect(tries.map((t) => t.clientRef), 'the outbox sent the first press\'s clientRef').toEqual([tries[0].clientRef, tries[0].clientRef]);
  expect(tries[1].submittedAt).toBe(tries[0].submittedAt);
  await waitForRecords(request, s, s.rooms[0], 1);
});

// M54: a cleaning draft (the form kept on the phone, photos included) is used only on the same
// India day and for at most 12 hours, but an expired one was never deleted: on a 2 GB phone
// their photos piled up. Opening a cleaning screen now deletes expired drafts.
test('expired cleaning drafts and their photos are deleted when a cleaning screen opens', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await signIn(page, s);
  await page.goto(`/s/${s.rooms[0].qrCode}`);
  await expect(page.locator('#locName')).toHaveText(s.rooms[0].name, { timeout: 60_000 });
  const draftKeys = () => page.evaluate(() => Outbox.store('drafts', 'readonly', (st) => st.getAllKeys()));
  const photo = [...fs.readFileSync(files[0])];
  await page.evaluate(async (bytes) => {
    const blob = new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' });
    const draft = (key, ageMs) => ({ key, shift: 'GENERAL', workerChoices: {}, notes: '', lateReason: '', photos: [blob, blob], savedAt: Date.now() - ageMs });
    await Outbox.store('drafts', 'readwrite', (st) => {
      st.put(draft('old-sup:old-room', 13 * 60 * 60 * 1000)); // past the 12 hours
      st.put(draft('old-sup:week-old-room', 7 * 24 * 60 * 60 * 1000));
      st.put(draft('other-sup:fresh-room', 0)); // saved just now (not a minute ago: that fails just after India midnight): kept
    });
  }, photo);
  expect((await draftKeys()).sort()).toEqual(['old-sup:old-room', 'old-sup:week-old-room', 'other-sup:fresh-room']);
  await page.goto(`/s/${s.rooms[1].qrCode}`);
  await expect(page.locator('#locName')).toHaveText(s.rooms[1].name, { timeout: 60_000 });
  await expect.poll(draftKeys, { timeout: 10_000 }).toEqual(['other-sup:fresh-room']);
});

// A record saved while the outbox is busy sending an older one was left waiting until the
// next page opened or the network came back: its screen said "Sending to the office…" all
// the while. Here room A's upload is slow (held) while the supervisor saves room B.
test('a room saved while an older one is still uploading is sent right after it', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await signIn(page, s);
  let release; const gate = new Promise((r) => { release = r; });
  let hold = true;
  await page.route('**/api/cleaning-records', async (r) => {
    if (r.request().method() === 'POST' && hold) await gate; // a slow 3G upload
    try { await r.continue(); } catch (e) { console.log('request left with its page:', e.message); }
  });
  await fillRoom(page, s, s.rooms[0], files);
  await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
  await fillRoom(page, s, s.rooms[1], files); // the next room's page sends room A again, still slow
  await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
  hold = false; release(); // room A's upload finishes
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 20_000 });
  await waitForRecords(request, s, s.rooms[0], 1);
  await waitForRecords(request, s, s.rooms[1], 1);
});

// Its own address: with the tests above, one address would pass 10 sign-ins in 15 minutes.
test.describe('not worse than production', () => {
test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.1.41' } });

// Production-vs-dev check, 31 Dec 2026. On production every room is sent on its own; one record
// that can never be sent must not hold back the rooms saved after it.
test('a record that can never be sent does not hold back the next room', async ({ page, request }, testInfo) => {
  test.setTimeout(150_000);
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await signIn(page, s);
  await page.addInitScript((bad) => {
    const real = window.fetch;
    window.fetch = function (url, init) {
      if (init && init.body instanceof FormData && init.body.get('locationId') === bad) return Promise.reject(new TypeError('Failed to fetch'));
      return real.apply(this, arguments);
    };
  }, s.rooms[0].id);
  for (const room of [s.rooms[0], s.rooms[1]]) {
    await fillRoom(page, s, room, files);
    await page.locator('#submitBtn').click();
    await page.locator('#_cfmYes').click();
    await expect(page.locator('#successView')).toContainText('Cleaning Saved!');
  }
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 60_000 });
  await waitForRecords(request, s, s.rooms[1], 1);
  expect((await records(request, s, s.rooms[0])).length).toBe(0);
  await expect(page.locator('#outboxBadge'), 'the first room is still kept on the phone').toContainText('1 room waiting to send');
});

test('phone storage that never answers: the form still opens and the room is sent directly', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await signIn(page, s);
  await page.addInitScript(() => { IDBFactory.prototype.open = function () { return {}; }; });
  await fillRoom(page, s, s.rooms[0], files);
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await waitForRecords(request, s, s.rooms[0], 1);
});

test('the photo store lost a photo: she is told, as on production', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 1);
  await signIn(page, s);
  await page.route('**/api/cleaning-records', async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    const res = await r.fetch(); const body = await res.json();
    return r.fulfill({ response: res, json: { ...body, _warning: '1 image(s) failed to upload.' } });
  });
  await fillRoom(page, s, s.rooms[0], files);
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('.toast', { hasText: '1 image(s) failed to upload' })).toBeVisible({ timeout: 20_000 });
});
});

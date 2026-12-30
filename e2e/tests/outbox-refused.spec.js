'use strict';

// A cleaning record the office refuses after Submit (finding supervisor-phone-01). The phone
// saves it first and shows "Cleaning Saved!" (outbox.js); the server can still refuse it: a
// worker switched off meanwhile, floor check-in needed, a late reason, already cleaned. The
// form and its draft were cleared at Submit, and the phone's list offered only "Remove", so
// the supervisor had to retake every photo. Production kept the form with its photos and
// showed the reason. Now "Open again" brings the record back as the room's form, with the
// reason shown, and it leaves the phone's list; fixed and submitted, it is saved once.
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, cameraPhoto, auth, ok, PASSWORD, pickRound } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.31' }, serviceWorkers: 'block' });

async function photos(testInfo, n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const p = await cameraPhoto(`IMG_31${i}.jpg`);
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

const worker = (page, w) => page.locator('#workerList label', { hasText: w.name }).locator('input');

// Room 1 with two photos, Asha and Ravi ticked and a note.
async function fillRoom(page, s, files) {
  await page.goto(`/s/${s.rooms[0].qrCode}`);
  await expect(page.locator('#locName')).toHaveText(s.rooms[0].name, { timeout: 60_000 });
  await pickRound(page, 'General');
  await page.locator('#photoInput').setInputFiles(files);
  await expect(page.locator('#photoCount')).toHaveText(String(files.length), { timeout: 60_000 });
  for (const w of s.workers.slice(0, 2)) { await worker(page, w).check(); await expect(worker(page, w)).toBeChecked(); }
  await page.locator('#notes').fill('Mopped and dusted');
}

async function submit(page) {
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
}

async function records(request, s) {
  const body = await ok(await request.get(`/api/cleaning-records?locationId=${s.rooms[0].id}&limit=50`, { headers: auth(s.admin) }));
  return body.records || body.data || body;
}

// The clientRef of every cleaning record the phone sends.
async function watchSends(page) {
  const refs = [];
  await page.route('**/api/cleaning-records', (r) => {
    if (r.request().method() === 'POST') {
      const body = (r.request().postDataBuffer() || Buffer.alloc(0)).toString('latin1');
      refs.push((/name="clientRef"\r\n\r\n([^\r]*)/.exec(body) || [])[1]);
    }
    return r.continue();
  });
  return refs;
}

// The reopened form: photos, the tick still possible, the note and the office's reason.
async function expectReopened(page, s) {
  await expect(page.locator('#locName')).toHaveText(s.rooms[0].name, { timeout: 60_000 });
  await expect(page.locator('#photoCount')).toHaveText('2', { timeout: 30_000 });
  await expect(page.locator('#notes')).toHaveValue('Mopped and dusted');
  await expect(worker(page, s.workers[1])).toBeChecked();
  await expect(worker(page, s.workers[0]), 'the switched-off worker is not offered').toHaveCount(0);
  await expect(page.locator('#formError')).toContainText('not found or inactive');
  await expect.poll(() => page.evaluate(async () => (await Outbox.all()).length), { message: 'it left the phone\'s list' }).toBe(0);
  await expect(page.locator('#outboxBadge')).toHaveCount(0);
}

async function expectSavedOnce(page, request, s, refs) {
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  await expect.poll(async () => (await records(request, s)).length, { timeout: 30_000 }).toBe(1);
  const [rec] = await records(request, s);
  expect((rec.images || []).length, 'both photos saved').toBe(2);
  expect(refs.length, 'refused once, then saved').toBe(2);
  expect(refs[0], 'sent with a clientRef').toMatch(/^[A-Za-z0-9-]{10,64}$/);
  expect(refs[1], 'the corrected record is a new send').not.toBe(refs[0]);
  await new Promise((r) => setTimeout(r, 3000)); // and no second copy arrives later
  expect((await records(request, s)).length).toBe(1);
}

test('refused after Submit (worker switched off): "Open again" on the screen brings the photos back; fixed, it is saved once', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 2);
  const refs = await watchSends(page);
  await signIn(page, s);
  await fillRoom(page, s, files);
  await ok(await request.delete(`/api/workers/${s.workers[0].id}`, { headers: auth(s.admin) })); // switched off by the admin meanwhile
  await submit(page);
  await expect(page.locator('#successView')).toContainText('Not Saved', { timeout: 30_000 });
  await expect(page.locator('#sendStatus')).toContainText('not found or inactive');

  await page.getByRole('link', { name: 'Open again' }).click();
  await expectReopened(page, s);
  await submit(page);
  await expectSavedOnce(page, request, s, refs);
});

test('refused after Submit: "Open again" in the phone\'s list on another screen; the form survives a reload', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 2);
  const refs = await watchSends(page);
  await signIn(page, s);
  await fillRoom(page, s, files);
  await ok(await request.delete(`/api/workers/${s.workers[0].id}`, { headers: auth(s.admin) }));
  await submit(page);
  await expect(page.locator('#successView')).toContainText('Not Saved', { timeout: 30_000 });

  await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
  await expect(page.locator('#outboxBadge')).toContainText('1 not saved');
  await page.locator('#outboxBadge').click();
  await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible();
  await page.getByRole('link', { name: 'Open again' }).click();
  await expectReopened(page, s);
  await page.reload(); // Android closed Chrome: the reopened form is kept on the phone
  await expect(page.locator('#photoCount')).toHaveText('2', { timeout: 30_000 });
  await expect(worker(page, s.workers[1])).toBeChecked();
  await submit(page);
  await expectSavedOnce(page, request, s, refs);
});

// Finding superadmin-suspend-fails-phone-outbox: a record waiting on the phone while the owner
// suspends the hospital got 403 "Organization is not active" and became "Not saved" for good;
// Active again did not bring it back. It now waits, as for a signed-out phone, and is sent
// once the hospital is active again.
test('a hospital suspended while a record waits on the phone: it keeps waiting and is sent when the hospital is active again', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request); const files = await photos(testInfo, 2);
  await signIn(page, s);
  await fillRoom(page, s, files);
  let offline = true;
  await page.route('**/api/cleaning-records', (r) => (r.request().method() === 'POST' && offline ? r.abort('internetdisconnected') : r.continue()));
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('No network', { timeout: 15_000 });

  const org = (status) => request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { status } });
  await ok(await org('SUSPENDED'));
  offline = false;
  const refused = page.waitForResponse((r) => r.url().endsWith('/api/cleaning-records') && r.request().method() === 'POST');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  expect((await refused).status()).toBe(403);
  await page.waitForTimeout(500);
  expect(await page.evaluate(async () => (await Outbox.all()).map((i) => i.status)), 'still waiting, not "not saved"').toEqual(['waiting']);
  await expect(page.locator('#outboxBadge')).toContainText('1 room waiting to send');
  await expect(page.locator('#successView')).not.toContainText('Not Saved');

  await ok(await org('ACTIVE'));
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });
  await expect.poll(async () => (await records(request, s)).length, { timeout: 30_000 }).toBe(1);
});

// Owner 2026-12-30: a room cleaned again within the same round (a spill, a discharge, a
// complaint). The second record is refused as before; "Open again" brings it back as an extra
// cleaning with the box ticked, she chooses the reason, and it is saved beside the round's own
// record, with its photos.
test('already cleaned in this round: "Open again" offers an extra cleaning; with a reason it is saved beside the round\'s record', async ({ page, request }, testInfo) => {
  test.setTimeout(180_000);
  const s = await setupHospital(request); const files = await photos(testInfo, 2);
  await signIn(page, s);
  await fillRoom(page, s, files);
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });

  await fillRoom(page, s, files); // the same room again in the same round
  await submit(page);
  await expect(page.locator('#successView')).toContainText('Not Saved', { timeout: 30_000 });
  await expect(page.locator('#sendStatus')).toContainText('already cleaned');
  await page.getByRole('link', { name: 'Open again' }).click();
  await expect(page.locator('#photoCount')).toHaveText('2', { timeout: 30_000 });
  await expect(page.locator('#formError')).toContainText('tick "Extra cleaning"');
  await expect(page.locator('#extraOn')).toBeChecked();
  await page.locator('input[name=extraReason][value=COMPLAINT]').check();
  await submit(page);
  await expect(page.locator('#sendStatus')).toContainText('Sent to the office', { timeout: 30_000 });

  await expect.poll(async () => (await records(request, s)).map((r) => r.extraReason || 'round').sort(), { timeout: 30_000 }).toEqual(['COMPLAINT', 'round']);
  const extra = (await records(request, s)).find((r) => r.extraReason);
  expect((extra.images || []).length, 'the extra cleaning keeps its photos').toBe(2);
});

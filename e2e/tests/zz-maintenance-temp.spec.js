'use strict';
// TEMPORARY (never committed): what phones do while the server move shows the maintenance answer.
const fs = require('node:fs'); const path = require('node:path');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, cameraPhoto, auth, ok, PASSWORD, pickRound, todayIST } = require('./helpers');
test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.77' }, serviceWorkers: 'block' });
test.setTimeout(240_000);
const cf = fs.readFileSync(path.join(__dirname, '../../infrastructure/move/Caddyfile.maintenance'), 'utf8');
const [api, html] = [...cf.matchAll(/respond `([^`]+)` 503/g)].map((m) => m[1]);
async function maintenance(page) {
  const h = (r) => (new URL(r.request().url()).pathname.startsWith('/api/')
    ? r.fulfill({ status: 503, contentType: 'application/json; charset=utf-8', headers: { 'Retry-After': '120', 'Cache-Control': 'no-store' }, body: api })
    : r.fulfill({ status: 503, contentType: 'text/html; charset=utf-8', headers: { 'Retry-After': '120' }, body: html }));
  await page.route('**/*', h); return () => page.unroute('**/*', h);
}
async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail); await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click(); await expect(page).toHaveURL(/supervisor-scan/);
}
async function fillRoom(page, s, room, testInfo) {
  const p = await cameraPhoto('IMG_1.jpg'); const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
  await page.goto(`/s/${room.qrCode}`); await expect(page.locator('#locName')).toHaveText(room.name);
  await pickRound(page, 'General'); await page.locator('#photoInput').setInputFiles([f]); await expect(page.locator('#photoCount')).toHaveText('1');
  await page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input').check();
}
const submit = async (page) => { await page.locator('#submitBtn').click(); await page.locator('#_cfmYes').click(); await expect(page.locator('#successView')).toContainText('Cleaning Saved!'); };
const records = async (request, s, room) => { const b = await ok(await request.get(`/api/cleaning-records?locationId=${room.id}&limit=50`, { headers: auth(s.admin) })); return b.records || b.data || b; };
async function settled(request, s, room, n) {
  await expect.poll(async () => (await records(request, s, room)).length, { timeout: 150_000, intervals: [1000] }).toBe(n);
  await new Promise((r) => setTimeout(r, 3000)); const list = await records(request, s, room); expect(list.length).toBe(n); return list;
}

test('cleaning submitted during the break, phone left alone: sent by itself, once, with the time of pressing', async ({ page, request }, ti) => {
  const s = await setupHospital(request); await signIn(page, s); await fillRoom(page, s, s.rooms[0], ti);
  const end = await maintenance(page); const pressed = Date.now(); await submit(page);
  await expect(page.locator('#outboxBadge')).toContainText('1 room waiting to send');
  await page.waitForTimeout(60_000); expect((await records(request, s, s.rooms[0])).length).toBe(0);
  await end(); const back = Date.now();
  const [r] = await settled(request, s, s.rooms[0], 1);
  console.log('SENT by itself', Math.round((Date.now() - 3000 - back) / 1000), 's after the app was back; images', (r.images || []).length, '; time differs from pressing by', Math.round(Math.abs(new Date(r.submittedAt || r.cleanedAt || r.createdAt) - pressed) / 1000), 's');
  expect((r.images || []).length).toBe(1);
});
test('the server saved it but the answer was lost at the moment of the stop: still one record; page reloaded in the break', async ({ page, request }, ti) => {
  const s = await setupHospital(request); await signIn(page, s); await fillRoom(page, s, s.rooms[0], ti);
  let cut = false;
  await page.route('**/api/cleaning-records', async (r) => { if (r.request().method() !== 'POST' || cut) return r.fallback(); cut = true; await r.fetch(); await r.abort('connectionreset'); });
  await submit(page); await expect.poll(() => cut).toBe(true); await settled(request, s, s.rooms[0], 1);
  const end = await maintenance(page); await page.reload(); await expect(page.locator('h1')).toHaveText('Short maintenance');
  await end(); await page.goto(`/${s.org.slug}/hk/supervisor-scan`); await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  await settled(request, s, s.rooms[0], 1);
});
for (const lost of [false, true]) test(`attendance with a photo saved ${lost ? 'when the answer is lost' : 'during the break'}: kept on the screen, Save again works, one row`, async ({ page, request }) => {
  const s = await setupHospital(request); const asha = s.workers[0];
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'advanced' } }));
  await page.addInitScript(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError')); });
  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click(); await page.getByRole('button', { name: 'Start Roster' }).click();
  await expect(page.getByText('Start your shift now?')).toBeVisible(); await page.locator('#_cfmYes').click();
  await page.getByRole('button', { name: 'No photo: give a reason' }).click(); await page.locator('#_prmInput').fill('Lens cracked'); await page.locator('#_prmYes').click();
  await expect(page.locator('.toast', { hasText: 'Punched IN' }).last()).toBeVisible();
  await page.locator('#wsList label', { hasText: asha.name }).locator('input').check({ timeout: 20_000 }); await page.locator('#wsSaveBtn').click();
  await expect(page.locator(`#aw-${asha.id}`)).toBeVisible();
  const p = await cameraPhoto('IMG_a.jpg');
  await page.evaluate(({ id, b }) => { workerPhotos[id] = new Blob([new Uint8Array(b)], { type: 'image/jpeg' }); renderWorkers && renderWorkers(); }, { id: asha.id, b: [...p.buffer] }).catch((e) => console.log('render', e.message.split('\n')[0]));
  const save = async () => { await page.getByRole('button', { name: 'Save Attendance' }).click(); await page.locator('#_cfmYes').click();
    const now = page.getByRole('button', { name: 'They started just now' }); if (await now.waitFor({ timeout: 4000 }).then(() => true, () => false)) await now.click(); };
  let end;
  if (lost) { let cut = false; await page.route('**/api/attendance/bulk', async (r) => { if (cut) return r.fallback(); cut = true; await r.fetch(); await r.abort('connectionreset'); }); }
  else end = await maintenance(page);
  await save();
  await expect(page.locator('.toast').filter({ hasText: /being moved|busy|Failed|Network/ }).first()).toBeVisible();
  expect(await page.evaluate((id) => !!workerPhotos[id], asha.id), 'photo still on the page').toBe(true);
  await page.waitForTimeout(3000); if (end) await end();
  await expect(page.getByRole('button', { name: 'Save Attendance' })).toBeEnabled(); await save();
  await expect(page.locator('#successView')).toBeVisible({ timeout: 45_000 });
  console.log('TOASTS', JSON.stringify(await page.locator('.toast').allTextContents()));
  const daily = await ok(await request.get(`/api/attendance?date=${todayIST()}`, { headers: auth(s.admin) }));
  const rows = daily.records.filter((r) => r.worker && r.worker.id === asha.id); expect(rows.length).toBe(1); expect(rows[0].status).toBe('PRESENT'); expect(rows[0].photoUrl).toBeTruthy();
});

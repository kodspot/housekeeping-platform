'use strict';

// The first morning after the release in a hospital like the live one (owner 31 Dec 2026): mode
// Advanced, a photo or a reason per worker, nobody uses clock times, all settings as for a
// hospital that was there before. The supervisor must meet the screens and questions of
// yesterday and nothing new; every question the page asks is listed and compared.
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { auth, ok, setupHospital, cameraPhoto, PASSWORD, pickRound } = require('./helpers');

test.use({
  ...devices['Pixel 7'], permissions: ['camera'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.1.42' }, serviceWorkers: 'block',
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

const signIn = async (page, s) => {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
};
const india = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

test('a morning as yesterday: photos, one reason, one late worker; no question about times, nothing about clock-outs', async ({ page, request }) => {
  test.setTimeout(180_000);
  const s = await setupHospital(request, { startHour: 0, startMin: 0, endHour: 8, endMin: 0 }, { live: true }); // long since started: a hospital with clock times would be asked
  const [asha, ravi, meena] = s.workers;
  const asked = [];
  await page.exposeFunction('__asked', (t) => asked.push(t));
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const wrap = (name) => { const real = App[name]; App[name] = function (m) { window.__asked(String(m).split('\n')[0]); return real.apply(this, arguments); }; };
    if (window.App) ['confirmDialog', 'promptDialog'].forEach(wrap);
  }));
  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  const ready = (id) => page.waitForFunction((v) => document.getElementById(v).videoWidth > 0, id);
  await page.locator('#_cfmYes').click(); // "Start your shift now?", as on production
  await ready('supCamVideo'); await page.locator('#supCamSnap').click();
  for (const w of s.workers) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  const row = (w) => page.locator(`#aw-${w.id}`);
  await row(asha).getByRole('button', { name: 'Take Photo' }).click();
  await ready('supCamVideo'); await page.locator('#supCamSnap').click();
  await page.locator(`label[for="att_${meena.id}_ABSENT"]`).click(); // not there yet
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  await page.locator('#_prmInput').fill('Camera broken'); await page.locator('#_prmYes').click(); // Ravi: no photo
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Attendance Saved');
  await page.getByRole('button', { name: 'Continue' }).click();

  // Meena arrives: Present and a photo. The photo says why the mark changes: nothing to type.
  await page.locator(`label[for="att_${meena.id}_PRESENT"]`).click();
  await row(meena).getByRole('button', { name: 'Take Photo' }).click();
  await ready('supCamVideo'); await page.locator('#supCamSnap').click();
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('#statPresent')).toHaveText('3');
  await expect(page.locator('#punchOutAllBtn')).toBeHidden();
  await expect(page.locator('#openFinishes')).toBeHidden();
  expect(asked, 'the questions of production, in its order').toEqual([
    'Start your shift now?', expect.stringContaining('No selfie captured for ' + ravi.name), 'Save attendance for 3 workers?', 'Save attendance for 1 worker?',
  ]);

  // The admin sees what she always saw: marks and photos, First in and Last out empty.
  const day = (await ok(await request.get('/api/attendance?date=' + india(), { headers: auth(s.admin) }))).records.filter((r) => r.status);
  expect(day.length).toBe(4);
  for (const r of day) expect([r.status, r.firstIn, r.lastOut, r.totalWorkMins, r.overtimeMins]).toEqual(['PRESENT', null, null, null, 0]);
  expect(day.filter((r) => r.photoUrl).length, 'Asha, Meena and the supervisor').toBe(3);

  // She goes to the next floor: her people come along with one tap.
  await page.getByTitle('Change floor').click();
  await page.locator('.setup-loc-item', { hasText: 'Floor 2' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  await expect(page.locator('.toast', { hasText: 'Your people from Floor 1 are ticked' }).last()).toBeVisible();
  await expect(page.locator('#wsList input:checked')).toHaveCount(3);
});

test('the phone\'s camera does not open in the page: the phone\'s own camera app takes the photo', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request, undefined, { live: true });
  await page.addInitScript(() => { navigator.mediaDevices.getUserMedia = () => new Promise(() => {}); }); // never answers, as on some old phones
  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  await page.locator('#_cfmYes').click();
  await expect(page.getByRole('button', { name: "Use the phone's camera" })).toBeVisible({ timeout: 12_000 });
  const p = await cameraPhoto('IMG_1.jpg'); const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
  await page.locator('#supCamPhoneInput').setInputFiles(f);
  await expect.poll(async () => (await ok(await request.get('/api/attendance?date=' + india(), { headers: auth(s.admin) }))).records.filter((r) => r.photoUrl).length, { timeout: 20_000 }).toBe(1);
});

test('the cleaning form is yesterday\'s: no new line; a form left from an earlier round is not brought back', async ({ page, request }, testInfo) => {
  const s = await setupHospital(request, undefined, { live: true });
  const p = await cameraPhoto('IMG_2.jpg'); const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
  await signIn(page, s);
  const room = s.rooms[0];
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name);
  await expect(page.locator('#extraSection')).toBeHidden();
  await pickRound(page, 'General');
  await page.locator('#photoInput').setInputFiles(f);
  await expect(page.locator('#photoCount')).toHaveText('1', { timeout: 30_000 });
  await page.waitForTimeout(800);
  // 40 minutes pass, another round is running by now.
  await page.evaluate(() => Outbox.store('drafts', 'readwrite', (st) => { const c = st.openCursor(); c.onsuccess = () => { if (c.result) c.result.update({ ...c.result.value, savedAt: Date.now() - 40 * 60000 }); }; }));
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#workerList input[name=workers]').first()).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page.locator('#photoCount'), 'the photo of the earlier visit is not this cleaning\'s').toHaveText('0');
});

'use strict';

// Owner 31 Dec 2026: changing floor and scanning must be clear buttons. A supervisor's floors of
// the day are buttons on Attendance; a floor with nobody on its list shows nobody (the people of
// the floor before stayed on the screen under "0 workers"); a scanned floor poster opens its
// workers' attendance; a scanned room offers "Room empty". Hospital set as one that worked
// before the settings arrived (mode Advanced), and one that keeps clock times (Semi).
const fs = require('node:fs');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok, cameraPhoto } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.1.51' } });

const signIn = async (page, s) => {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
};
const floorButton = (page, name) => page.locator('#floorBar .floor-btn', { hasText: name });
const notNow = (page) => page.locator('#_cfmNo').click(); // "Start your shift now?": this test is about the workers
// Ticked Present by default but not saved: she is asked once per floor (owner 31 Dec 2026, AA11).
const leave = (page) => page.getByRole('button', { name: 'Leave without saving' }).click();
const addPeople = async (page, workers) => {
  for (const w of workers) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  await expect(page.locator('#workerModal')).toBeHidden();
};

for (const live of [true, false]) {
  test(`floors are buttons, and an empty floor shows nobody (${live ? 'Advanced, as a hospital from before' : 'Semi with clock times'})`, async ({ page, request }) => {
    test.setTimeout(120_000);
    const s = await setupHospital(request, undefined, { live });
    const [asha, ravi, meena] = s.workers;
    await signIn(page, s);

    // The poster of floor 1, from the Scan screen.
    await page.locator('#manualCode').fill(s.floors[0].qrCode);
    await page.getByRole('button', { name: 'Look Up' }).click();
    await page.getByRole('link', { name: "Workers' attendance" }).click();
    await notNow(page);
    await addPeople(page, [asha, ravi]);
    await expect(floorButton(page, 'Floor 1')).toContainText('2 people');
    await expect(page.locator(`#aw-${ravi.id}`)).toBeVisible();

    // Floor 2: closed without adding anyone.
    await page.getByRole('button', { name: '+ Floor' }).click();
    await expect(page.getByText('2 people on this floor are ticked but not saved yet.')).toBeVisible();
    await leave(page);
    await page.locator('.setup-loc-item', { hasText: 'Floor 2' }).click();
    await page.getByRole('button', { name: 'Start Roster' }).click();
    await notNow(page);
    await expect(page.locator('#wsList input').first()).toBeVisible();
    await page.locator('#workerModal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#rosterLoc')).toContainText('Floor 2');
    await expect(floorButton(page, 'Floor 2')).toHaveAttribute('aria-pressed', 'true');
    await expect(floorButton(page, 'Floor 2')).toContainText('0 people');
    await expect(page.locator('.att-worker'), 'nobody of floor 1 stays on the screen').toHaveCount(0);
    await expect(page.locator('#statPresent')).toHaveText('0');
    await expect(page.getByRole('button', { name: 'Save Attendance' })).toBeHidden();

    // Added from the button in the empty list.
    await page.getByRole('button', { name: 'Add people' }).click();
    for (const w of [asha, ravi]) await page.locator('#wsList label', { hasText: w.name }).locator('input').uncheck();
    await addPeople(page, [meena]);
    await expect(page.locator('.att-worker')).toHaveCount(1);

    // One tap back and forth: each floor its own people, also after the page is opened again.
    await floorButton(page, 'Floor 1').click();
    await leave(page);
    await expect(page.locator('#rosterLoc')).toContainText('Floor 1');
    await expect(page.locator('.att-worker')).toHaveCount(2);
    await page.reload();
    await expect(page.locator('#rosterLoc')).toContainText('Floor 1');
    await expect(floorButton(page, 'Floor 2')).toContainText('1 person');

    // Something not saved: asked before leaving; No stays, and the mark is still there.
    await page.locator(`label[for="att_${ravi.id}_ABSENT"]`).click();
    await floorButton(page, 'Floor 2').click();
    await expect(page.getByText('You have unsaved attendance changes')).toBeVisible();
    await page.locator('#_cfmNo').click();
    await expect(page.locator('#rosterLoc')).toContainText('Floor 1');
    await expect(page.locator(`#att_${ravi.id}_ABSENT`)).toBeChecked();

    // "+ Floor" by mistake: her floor's button brings her back.
    await page.getByRole('button', { name: '+ Floor' }).click();
    await page.locator('#_cfmYes').click();
    await expect(page.locator('#setupView')).toBeVisible();
    await floorButton(page, 'Floor 1').click();
    await expect(page.locator('.att-worker')).toHaveCount(2);

    // No breaks in the work shift: no Tea or Lunch.
    await expect(page.locator('.break-toggle')).toHaveCount(0);
    await expect(page.locator('#breakPanel')).toBeHidden();
  });
}

test('a scanned room: "Room empty" takes one photo, then the card asks what is true now', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request, undefined, { live: true, vacantRooms: true });
  const room = s.rooms[0], h = { headers: auth(s.admin) };
  await ok(await request.put(`/api/locations/${room.id}/schedule`, { ...h, data: { frequency: 'ONCE_DAILY', shifts: ['GENERAL'] } }));
  const state = async () => (await ok(await request.get('/api/room-vacancies?state=all', h))).vacancies.map((v) => v.status);
  await signIn(page, s);
  const scan = async () => {
    await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
    await page.locator('#manualCode').fill(room.qrCode);
    await page.getByRole('button', { name: 'Look Up' }).click();
  };

  await scan();
  await expect(page.locator('#locActions a')).toHaveText(['Cleaning Record', 'Room empty (no patient)']);
  await page.getByRole('link', { name: 'Room empty (no patient)' }).click();
  await expect(page.locator('#cleanForm')).toBeHidden();
  await expect(page.getByText('Take one photo of the empty room')).toBeVisible();
  await page.getByRole('button', { name: 'Not empty: record cleaning' }).click(); // pressed by mistake
  await expect(page.locator('#cleanForm')).toBeVisible();

  await scan();
  await page.getByRole('link', { name: 'Room empty (no patient)' }).click();
  const p = await cameraPhoto('IMG_empty.jpg'); const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
  await page.locator('#vacantPhotoInput').setInputFiles([f]);
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#sendStatus')).toHaveText('✅ Sent to the office', { timeout: 60_000 });
  expect(await state()).toEqual(['VACANT']);

  await scan();
  await expect(page.locator('#locActions')).toContainText(`by ${s.supName}`);
  await page.getByRole('link', { name: 'Still empty, record cleaning' }).click();
  await expect(page.locator('#cleanForm')).toBeVisible();
  expect(await state()).toEqual(['VACANT']);

  await scan();
  await page.getByRole('link', { name: 'Patient is here now' }).click();
  await expect(page.locator('#cleanForm')).toBeVisible();
  await expect.poll(state, { timeout: 30_000 }).toEqual(['ENDED']);
  // Loaded again later, after another empty mark: the old press is not repeated.
  expect(new URL(page.url()).searchParams.get('room')).toBeNull();
});

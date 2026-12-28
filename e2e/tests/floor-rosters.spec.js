'use strict';

// A supervisor works floor 1, then floor 2, on the same day. The cleaning screen pins the
// workers present on the room's floor at the top, ticked ("✓ Present"). Owner rule
// (2026-12-07): a worker is marked once a day and shows on every floor where a supervisor
// added them. Bug: the Attendance screen kept ONE roster per supervisor per day and moved it
// to the new floor, so floor 1 lost its workers and floor 2 got floor 1's workers too.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, todayIST } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.19' } });

async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
}

// The supervisor's own "Start your shift now?" (semi mode): No, this test is about the workers.
async function skipOwnShiftStart(page) {
  if (await page.getByText('Start your shift now?').waitFor({ timeout: 6000 }).then(() => true, () => false)) {
    await page.locator('#_cfmNo').click();
  }
}

// Adds the workers to the open floor's roster and saves them present (no selfie: a reason).
async function addAndSave(page, workers) {
  if (!(await page.locator('#wsList').isVisible())) await page.getByTitle('Manage workers').click();
  for (const w of workers) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  await expect(page.locator('.toast', { hasText: 'Workers updated' }).last()).toBeVisible();
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  // One "no selfie" reason per worker on the roster without a photo, then "Save attendance?".
  for (let i = 0; i < 10; i++) {
    if (await page.locator('#_prmInput').waitFor({ timeout: 1500 }).then(() => true, () => false)) {
      await page.locator('#_prmInput').fill('no camera in test');
      await page.locator('#_prmYes').click();
      continue;
    }
    if (await page.locator('#_cfmYes').isVisible()) { await page.locator('#_cfmYes').click(); break; }
  }
  await expect(page.locator('#successView')).toBeVisible();
  await expect(page.locator('#successView')).toContainText('Attendance Saved');
  await page.getByRole('button', { name: 'Continue' }).click();
}

// Names pinned as present on the cleaning screen of a room.
async function expectPinned(page, room, names) {
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name);
  await expect(page.locator('#workerList label.worker-item').first()).toBeVisible();
  await expect(page.locator('#workerList label.worker-present .worker-item-name')).toHaveText(names);
}

async function rostersByFloor(request, s) {
  const res = await request.get(`/api/duty-roster?date=${todayIST()}`, { headers: auth(s.admin) });
  const { rosters } = await res.json();
  return Object.fromEntries(rosters.map((r) => [r.location.name, r._count.workers]));
}

for (const how of ['Change floor button', 'floor 2 QR scanned on the Attendance screen']) {
  test(`each floor keeps its own workers (floor 2 reached by ${how})`, async ({ page, request }) => {
    test.setTimeout(150_000);
    const s = await setupHospital(request);
    const [asha, ravi, meena] = s.workers;
    await signIn(page, s);

    // Floor 1: Asha and Ravi.
    await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
    await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
    await page.getByRole('button', { name: 'Start Roster' }).click();
    await skipOwnShiftStart(page);
    await addAndSave(page, [asha, ravi]);

    // Floor 2: Meena.
    if (how === 'Change floor button') {
      await page.getByTitle('Change floor').click();
      await page.locator('.setup-loc-item', { hasText: 'Floor 2' }).click();
      await page.getByRole('button', { name: 'Start Roster' }).click();
    } else {
      await page.goto(`/${s.org.slug}/hk/supervisor-attendance?qr=${s.floors[1].qrCode}`);
    }
    await skipOwnShiftStart(page);
    await expect(page.locator('#rosterLoc')).toContainText('Floor 2');
    await addAndSave(page, [meena]);

    expect(await rostersByFloor(request, s)).toEqual({ 'Floor 1': 2, 'Floor 2': 1 });
    await expectPinned(page, s.rooms[0], [asha.name, ravi.name]);
    await expectPinned(page, s.rooms[2], [meena.name]);

    // Back on floor 1 later: its roster opens with its own workers, nobody is moved.
    await page.goto(`/${s.org.slug}/hk/supervisor-attendance?qr=${s.floors[0].qrCode}`);
    await skipOwnShiftStart(page);
    await expect(page.locator('#rosterLoc')).toContainText('Floor 1');
    await expect(page.locator('#rosterMeta')).toContainText('2 workers');
    expect(await rostersByFloor(request, s)).toEqual({ 'Floor 1': 2, 'Floor 2': 1 });
  });
}

// Finding attendance-roster-reopens-newest-floor: the Attendance screen opened again (reload,
// menu, Android closing Chrome) showed the floor whose roster was CREATED last, not the floor
// the supervisor was on. Production reopened the floor last chosen.
test('the Attendance screen opened again shows the floor the supervisor was last on', async ({ page, request }) => {
  test.setTimeout(150_000);
  const s = await setupHospital(request);
  const [asha, , meena] = s.workers;
  await signIn(page, s);
  const openFloor = async (name) => {
    await page.locator('.setup-loc-item', { hasText: name }).click();
    await page.getByRole('button', { name: 'Start Roster' }).click();
    await skipOwnShiftStart(page);
    await expect(page.locator('#rosterLoc')).toContainText(name);
  };
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await openFloor('Floor 1');
  await addAndSave(page, [asha]);
  await page.getByTitle('Change floor').click();
  await openFloor('Floor 2');
  await addAndSave(page, [meena]);
  await page.getByTitle('Change floor').click();
  await openFloor('Floor 1'); // back on floor 1

  await page.reload();
  await expect(page.locator('#rosterLoc')).toContainText('Floor 1', { timeout: 30_000 });
  await page.goto(`/${s.org.slug}/hk/supervisor-scan`);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`); // from the menu
  await expect(page.locator('#rosterLoc')).toContainText('Floor 1', { timeout: 30_000 });
});

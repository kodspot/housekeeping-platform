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
// startTimes: what to do on "When did they start work?" (asked when the Save comes after the
// work shift began; the test shift starts at midnight). Default: "They started just now".
async function addAndSave(page, workers, startTimes) {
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
  const justNow = page.getByRole('button', { name: 'They started just now' });
  if (await justNow.waitFor({ timeout: 4000 }).then(() => true, () => false)) {
    if (startTimes) await startTimes(); else await justNow.click();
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
    // The new floor's list offers the team she was with (31 Dec 2026: on production her team moved
    // with her). Another team works here: she unticks them.
    if (!(await page.locator('#wsList').isVisible())) await page.getByTitle('Manage workers').click();
    for (const w of [asha, ravi]) {
      const box = page.locator('#wsList label', { hasText: w.name }).locator('input');
      await expect(box).toBeChecked();
      await box.uncheck();
    }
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

// Owner decision 2026-12-30: the supervisor may arrive after her workers. Saving them after the
// work shift began asks "When did they start work?"; she sets everyone to one time and one
// worker to another. The stated times become the clock-ins, with who entered them.
test('start times: one time for everyone, another for one worker, kept as their clock-ins', async ({ page, request }) => {
  test.setTimeout(150_000);
  const s = await setupHospital(request);
  const [asha, ravi] = s.workers;
  // Two times that have passed today in India, whatever the hour (just after midnight: 00:00 for both).
  const nowIST = new Date(Date.now() + 5.5 * 3600000);
  const mins = nowIST.getUTCHours() * 60 + nowIST.getUTCMinutes();
  const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const forAll = hhmm(Math.max(0, mins - 40)), forRavi = hhmm(Math.max(0, mins - 15));

  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  await skipOwnShiftStart(page);
  await addAndSave(page, [asha, ravi], async () => {
    await expect(page.getByText('When did they start work?')).toBeVisible();
    await page.locator('#_stAll').fill(forAll);
    await page.locator('#_stAll').dispatchEvent('change');
    await page.locator(`input[data-w="${ravi.id}"]`).fill(forRavi);
    await page.getByRole('button', { name: 'Save with these times' }).click();
  });

  const clockIn = async (w) => {
    const res = await request.get(`/api/time-punch?date=${todayIST()}&workerId=${w.id}`, { headers: auth(s.admin) });
    const body = await res.json();
    const list = Array.isArray(body) ? body : (body.punches || []);
    expect(list.length, `${w.name} has one clock-in`).toBe(1);
    return [list[0].punchType, new Date(list[0].punchTime).toISOString(), list[0].note];
  };
  const iso = (t) => new Date(`${todayIST()}T${t}:00+05:30`).toISOString();
  expect(await clockIn(asha)).toEqual(['IN', iso(forAll), 'Start time entered with attendance']);
  expect(await clockIn(ravi)).toEqual(['IN', iso(forRavi), 'Start time entered with attendance']);
});

// Owner decision 2026-12-30, in a real browser: a supervisor's Attendance page was opened
// before someone else marked a worker. Her Save must not turn him Present again: the newer
// mark is kept, the page says so by name, and the list then shows the saved marks.
test('an old page does not undo a newer mark: the admin\'s Absent is kept and the supervisor is told', async ({ page, request }) => {
  test.setTimeout(150_000);
  const s = await setupHospital(request);
  const [asha, ravi] = s.workers;
  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  await skipOwnShiftStart(page);
  // Her list now shows Asha and Ravi, both unsaved (Present ticked by default).
  if (!(await page.locator('#wsList').isVisible())) await page.getByTitle('Manage workers').click();
  for (const w of [asha, ravi]) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  await expect(page.locator('.toast', { hasText: 'Workers updated' }).last()).toBeVisible();
  // Her list has been read again and shows both unsaved. (Without this wait the admin's mark
  // below could land before that reading: the page then knew of it and nothing was kept. That
  // was this test's occasional miss on CI, 30 Dec.)
  await expect(page.locator(`#att_${ravi.id}_PRESENT`)).toBeChecked();

  // Meanwhile the admin marks Ravi Absent (he called in sick).
  const mark = await request.post('/api/attendance/bulk', { headers: auth(s.admin), data: { date: todayIST(), shift: 'GENERAL', records: [{ workerId: ravi.id, status: 'ABSENT' }] } });
  expect(mark.ok()).toBeTruthy();

  // She saves without refreshing.
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  for (let i = 0; i < 10; i++) {
    if (await page.locator('#_prmInput').waitFor({ timeout: 1500 }).then(() => true, () => false)) {
      await page.locator('#_prmInput').fill('no camera in test');
      await page.locator('#_prmYes').click();
      continue;
    }
    if (await page.locator('#_cfmYes').isVisible()) { await page.locator('#_cfmYes').click(); break; }
  }
  // "When did they start work?" comes first (the test shift began at midnight): wait for it or
  // for the notice itself, not for a fixed time.
  const justNow = page.getByRole('button', { name: 'They started just now' });
  const kept = page.getByText(`${ravi.name} was marked Absent by`);
  await expect(justNow.or(kept).first()).toBeVisible({ timeout: 20000 });
  if (await justNow.isVisible()) await justNow.click();

  await expect(kept).toBeVisible();
  await expect(page.getByText('Only the admin can change it.')).toBeVisible();
  await page.getByRole('button', { name: 'OK' }).click();

  const daily = await (await request.get(`/api/attendance?date=${todayIST()}`, { headers: auth(s.admin) })).json();
  const of = (w) => { const r = daily.records.find((x) => x.worker && x.worker.id === w.id); return [r.status, r.source]; };
  expect(of(ravi)).toEqual(['ABSENT', 'admin']);
  expect(of(asha)).toEqual(['PRESENT', 'supervisor']);
});

// Owner 2026-12-30, in a real browser: in a hospital where people take their offs on any day,
// the supervisor notes "Ravi is off today". He is then not ticked Present, so her quick Save
// marks only the others, and the list says who is off.
test('a worker noted as off today is not saved Present by a quick Save', async ({ page, request }) => {
  test.setTimeout(150_000);
  const s = await setupHospital(request);
  const [asha, ravi] = s.workers;
  const pass = await (await request.post('/api/settings/confirm-password', { headers: auth(s.admin), data: { password: PASSWORD } })).json();
  const rule = await request.put('/api/settings/weekly-offs', { headers: { ...auth(s.admin), 'x-confirm-token': pass.confirmToken }, data: { mode: 'FLEXIBLE', days: [0], from: 'this' } });
  expect(rule.ok(), await rule.text()).toBeTruthy();
  // They joined today: without a joining date a person is counted from the 1st of the month.
  for (const w of [asha, ravi]) {
    const joined = await request.patch(`/api/workers/${w.id}`, { headers: auth(s.admin), data: { dateOfJoin: todayIST() } });
    expect(joined.ok(), await joined.text()).toBeTruthy();
  }

  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  await skipOwnShiftStart(page);
  if (!(await page.locator('#wsList').isVisible())) await page.getByTitle('Manage workers').click();
  for (const w of [asha, ravi]) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  await expect(page.locator('.toast', { hasText: 'Workers updated' }).last()).toBeVisible();

  // Both start ticked Present, each with their month's offs.
  const raviRow = page.locator(`#aw-${ravi.id}`), ashaRow = page.locator(`#aw-${asha.id}`);
  await expect(raviRow.locator(`#att_${ravi.id}_PRESENT`)).toBeChecked();
  await expect(raviRow.locator('.att-off-line')).toContainText('Offs this month: 0 of');
  const noOffsLeft = (await raviRow.locator('.att-off-line').textContent()).includes('0 of 0'); // joined after the month's last Sunday

  // Ravi said he is off today.
  await raviRow.getByRole('button', { name: 'Note an off' }).click();
  await page.getByRole('button', { name: /^Off on / }).first().click();
  if (noOffsLeft) await page.locator('#_cfmYes').click(); // "no offs left this month ... Note it anyway?"
  await expect(page.locator('.toast', { hasText: `${ravi.name} is off on` }).last()).toBeVisible();
  await expect(raviRow.locator('.att-off-line')).toContainText('Off today');
  await expect(raviRow.locator(`#att_${ravi.id}_PRESENT`)).not.toBeChecked();
  await expect(ashaRow.locator(`#att_${asha.id}_PRESENT`)).toBeChecked();
  await expect(page.locator('#offStrip')).toContainText(ravi.name);

  // The quick Save.
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  for (let i = 0; i < 10; i++) {
    if (await page.locator('#_prmInput').waitFor({ timeout: 1500 }).then(() => true, () => false)) {
      await page.locator('#_prmInput').fill('no camera in test');
      await page.locator('#_prmYes').click();
      continue;
    }
    if (await page.locator('#_cfmYes').isVisible()) { await page.locator('#_cfmYes').click(); break; }
  }
  const justNow = page.getByRole('button', { name: 'They started just now' });
  await expect(async () => { expect((await justNow.isVisible()) || (await page.locator('#successView').isVisible())).toBeTruthy(); }).toPass({ timeout: 20000 });
  if (await justNow.isVisible()) await justNow.click();
  await expect(page.locator('#successView')).toBeVisible();

  const daily = await (await request.get(`/api/attendance?date=${todayIST()}`, { headers: auth(s.admin) })).json();
  const of = (w) => { const r = daily.records.find((x) => x.worker && x.worker.id === w.id); return [r.status, r.offToday || null]; };
  expect(of(asha)).toEqual(['PRESENT', null]);
  expect(of(ravi)).toEqual([null, 'planned']);
});

// Owner 2026-12-30, "weak network and no network during attendance work". Attendance is not
// kept on the phone for later (only cleaning records are): without network the Save must say
// so, keep every tick on the screen, save nothing by halves, and work as soon as the network
// is back. Noting an off without network says the month is counted correctly either way.
test('no network while saving attendance: she is told, her ticks stay, and the same Save works when the network is back', async ({ page, request, context }) => {
  test.setTimeout(180_000);
  const s = await setupHospital(request);
  const [asha, ravi] = s.workers;
  const pass = await (await request.post('/api/settings/confirm-password', { headers: auth(s.admin), data: { password: PASSWORD } })).json();
  await request.put('/api/settings/weekly-offs', { headers: { ...auth(s.admin), 'x-confirm-token': pass.confirmToken }, data: { mode: 'FLEXIBLE', days: [0], from: 'this' } });
  await signIn(page, s);
  await page.goto(`/${s.org.slug}/hk/supervisor-attendance`);
  await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
  await page.getByRole('button', { name: 'Start Roster' }).click();
  await skipOwnShiftStart(page);
  if (!(await page.locator('#wsList').isVisible())) await page.getByTitle('Manage workers').click();
  for (const w of [asha, ravi]) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  await expect(page.locator(`#att_${ravi.id}_PRESENT`)).toBeChecked();
  await page.locator(`label[for="att_${ravi.id}_ABSENT"]`).click(); // Ravi did not come

  await context.setOffline(true);
  // Noting an off needs the network too: she is told it can wait.
  await page.locator(`#aw-${asha.id}`).getByRole('button', { name: 'Note an off' }).click();
  await page.getByRole('button', { name: /^Off on / }).first().click();
  if (await page.locator('#_cfmYes').waitFor({ timeout: 1500 }).then(() => true, () => false)) await page.locator('#_cfmYes').click();
  await expect(page.locator('.toast', { hasText: 'Note it again later' }).last()).toBeVisible();

  const save = async () => {
    await page.getByRole('button', { name: 'Save Attendance' }).click();
    for (let i = 0; i < 10; i++) {
      if (await page.locator('#_prmInput').waitFor({ timeout: 1500 }).then(() => true, () => false)) {
        await page.locator('#_prmInput').fill('no camera in test');
        await page.locator('#_prmYes').click();
        continue;
      }
      if (await page.locator('#_cfmYes').isVisible()) { await page.locator('#_cfmYes').click(); break; }
    }
    const justNow = page.getByRole('button', { name: 'They started just now' });
    if (await justNow.waitFor({ timeout: 6000 }).then(() => true, () => false)) await justNow.click();
  };
  await save();
  await expect(page.locator('.toast', { hasText: /Network error|Failed to save/ }).last()).toBeVisible({ timeout: 20000 });
  await expect(page.locator('#successView')).toBeHidden();
  await expect(page.locator(`#att_${ravi.id}_ABSENT`), 'her tick for Ravi is still there').toBeChecked();
  await expect(page.locator(`#att_${asha.id}_PRESENT`)).toBeChecked();
  await expect(page.getByRole('button', { name: 'Save Attendance' })).toBeEnabled();

  await context.setOffline(false);
  const before = await (await request.get(`/api/attendance?date=${todayIST()}`, { headers: auth(s.admin) })).json();
  expect(before.records.filter((r) => r.status).length, 'nothing was saved while offline').toBe(0);
  await save();
  await expect(page.locator('#successView')).toBeVisible({ timeout: 20000 });
  const daily = await (await request.get(`/api/attendance?date=${todayIST()}`, { headers: auth(s.admin) })).json();
  const of = (w) => daily.records.find((x) => x.worker && x.worker.id === w.id).status;
  expect([of(asha), of(ravi)]).toEqual(['PRESENT', 'ABSENT']);
});

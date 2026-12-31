'use strict';

// A supervisor's working day on a phone, clicked through the real screens:
// sign in, scan a room QR with the camera, selfie attendance, floor roster,
// worker attendance with photos, clock-in, breaks, cleaning records with
// photos, a ticket, the day summary and clock-out.
const os = require('node:os');
const path = require('node:path');
const { test, expect, devices } = require('@playwright/test');
const { auth, minutesIST, photo, ok, setupHospital, writeCameraFeed, watchScreens, pickRound } = require('./helpers');

// The phone's camera is a video file of the first room's QR code.
const CAMERA_FEED = path.join(os.tmpdir(), 'hk-e2e-camera.y4m');

test.use({
  ...devices['Pixel 7'],
  permissions: ['camera'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${CAMERA_FEED}`] },
  // Its own address, so the app's login limit counts each test file separately.
  extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.2' },
});

test('a supervisor works a full day on a phone', async ({ page, request, baseURL }, testInfo) => {
  test.setTimeout(240_000);
  // The work shift below starts "now" and ends at 23:59, which needs some day left.
  test.skip(minutesIST() > 23 * 60 + 40, 'Too close to midnight in India for a same-day shift; run again after 00:00 IST.');

  const now = Math.max(0, minutesIST() - 1);
  // Requirement changed (owner 31 Dec 2026): Break buttons show only when the work shift has breaks set up.
  const breaks = [{ name: 'Tea Break', startHour: 23, startMin: 45, durationMins: 5 }, { name: 'Lunch Break', startHour: 23, startMin: 50, durationMins: 5 }];
  const s = await setupHospital(request, { startHour: Math.floor(now / 60), startMin: now % 60, endHour: 23, endMin: 59, breaks });
  const [asha, ravi, meena] = s.workers;
  const [ward101, ward102, icu201] = s.rooms;
  await writeCameraFeed(CAMERA_FEED, `${baseURL}/s/${ward101.qrCode}`);

  const { step, finish } = await watchScreens(page, test, testInfo);
  const pageErrors = [];
  // The pages stop their own script with `throw ''` (for example while redirecting); only real errors have a message.
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });
  const toast = (text) => expect(page.locator('.toast', { hasText: text }).last()).toBeVisible();
  const confirm = () => page.locator('#_cfmYes').click();
  const cameraReady = (videoId) => page.waitForFunction((id) => document.getElementById(id).videoWidth > 0, videoId);
  const open = (name) => page.goto(`/${s.org.slug}/hk/${name}`);
  // On a phone the pages are reached through the menu drawer.
  const menu = async (name) => { await page.getByRole('button', { name: 'Menu', exact: true }).click(); await page.locator('#svDrawer a', { hasText: name }).click(); };
  const row = (worker) => page.locator(`#aw-${worker.id}`);

  await step('signs in', async () => {
    await open('supervisor-login');
    await page.locator('#email').fill(s.supEmail);
    await page.locator('#password').fill(s.password);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/supervisor-scan/);
  });

  await step('scans the room QR with the camera and marks own attendance with a selfie', async () => {
    await page.locator('#startBtn').click();
    await expect(page.locator('#locationCard')).toContainText('Ward 101');
    await expect(page.locator('#locationCard')).toContainText('ROOM in Floor 1');

    await page.getByRole('button', { name: 'Take Selfie & Mark Present' }).click();
    await cameraReady('selfieVideo');
    await page.locator('#selfieCaptureBtn').click();
    await toast('Marked Present');
    await expect(page.locator('#attSection')).toContainText('You are already marked Present for today');
  });

  await step('opens Attendance and picks the floor', async () => {
    await menu('Attendance');
    await page.locator('.setup-loc-item', { hasText: 'Floor 1' }).click();
    await page.getByRole('button', { name: 'Start Roster' }).click();
    // No "start your shift" question: the selfie on the scan screen already clocked the supervisor in.
  });

  await step('adds three workers to the roster', async () => {
    for (const w of s.workers) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
    await page.locator('#wsSaveBtn').click();
    await toast('Workers updated');
    for (const w of s.workers) await expect(row(w)).toBeVisible();
  });

  // Owner review 29 Dec 2026 (requirement changed): attendance photos come from the live camera
  // only. This step used to give the second worker a stored picture through "Select Image".
  await step('marks them present: two camera photos, and a reason for no photo', async () => {
    for (const worker of [asha, ravi]) {
      await row(worker).getByRole('button', { name: 'Take Photo' }).click();
      await cameraReady('supCamVideo');
      await expect(page.locator('#supCamPhone'), 'offered only when the camera does not start').toBeHidden();
      await expect(page.locator('#cameraModal').getByText('Select Image')).toHaveCount(0);
      await page.locator('#supCamSnap').click();
      await expect(row(worker).locator('.att-photo-btn')).toHaveText('✓ Photo taken');
    }

    await page.getByRole('button', { name: 'Save Attendance' }).click();
    await expect(page.getByText(`No selfie captured for ${meena.name}`)).toBeVisible();
    await page.locator('#_prmInput').fill('Phone camera not working');
    await page.locator('#_prmYes').click();
    await expect(page.getByText('Save attendance for')).toBeVisible();
    await confirm();
    await expect(page.locator('#successView')).toContainText('Attendance Saved');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('#statPresent')).toHaveText('3');
  });

  // Owner decision 2026-12-30 (W7): the Save clocks every worker marked Present in, also the
  // one saved with a reason and no photo (before: she needed a Punch IN by hand).
  await step('clock-in: with the Save, for the workers with a photo and the one saved with a reason', async () => {
    for (const w of [asha, ravi, meena]) await expect(row(w)).toContainText('Clocked In');
  });

  await step('tea break and lunch break: start and end', async () => {
    for (const [label, name] of [['Tea', 'Tea Break'], ['Lunch', 'Lunch Break']]) {
      await row(asha).locator('.break-toggle.idle', { hasText: label }).click();
      await expect(page.getByText(`Start ${name} for ${asha.name}?`)).toBeVisible();
      await confirm();
      await toast(`${name} started`);
      await row(asha).locator('.break-toggle.active').click();
      await expect(page.getByText(`End ${name} for ${asha.name}?`)).toBeVisible();
      await confirm();
      await toast(`${name} ended`);
    }
    await expect(row(asha).locator('.break-toggle.done')).toHaveCount(2);
  });

  // The cleaning form, once a room is open: pick the General round, add photos, tick workers, submit.
  const submitCleaning = async (roomName, addPhotos, tick = []) => {
    await expect(page.locator('#locName')).toHaveText(roomName);
    await pickRound(page, 'General');
    await expect(page.locator('#workerList input[name=workers]').first()).toBeVisible();
    const count = await addPhotos();
    await expect(page.locator('#photoCount')).toHaveText(String(count));
    for (const w of tick) await page.locator('#workerList label', { hasText: w.name }).locator('input').check();
    await page.locator('#submitBtn').click();
    await expect(page.getByText('Submit cleaning record?')).toBeVisible();
    await confirm();
    // Saved on the phone first (outbox); the screen is in the page from the start, so wait until it shows.
    await expect(page.locator('#successView')).toBeVisible();
    await expect(page.locator('#successView .success-title')).toHaveText('Cleaning Saved!');
    await expect(page.locator('#successDetails')).toContainText(`Photos uploaded: ${count} of ${count}`);
  };
  const addPhoto = async (...labels) => page.locator('#photoInput').setInputFiles(await Promise.all(labels.map((l) => photo(l))));

  await step('cleaning, room 1: camera scan, one photo, present workers already ticked', async () => {
    await menu('Scan QR');
    await page.locator('#startBtn').click();
    await expect(page.locator('#locationCard')).toContainText('Ward 101');
    await page.getByRole('link', { name: 'Cleaning Record' }).click();
    await submitCleaning('Ward 101', async () => { await addPhoto('ward-101'); return 1; });
    await expect(page.locator('#successDetails')).toContainText('Workers: 3');
  });

  await step('cleaning, room 2: code typed by hand, three photos added one by one', async () => {
    await page.locator('#scanNextLink').click();
    await page.locator('#manualCode').fill(ward102.qrCode);
    await page.getByRole('button', { name: 'Look Up' }).click();
    await expect(page.locator('#locationCard')).toContainText('Ward 102');
    await page.getByRole('link', { name: 'Cleaning Record' }).click();
    await submitCleaning('Ward 102', async () => {
      for (const [i, label] of ['ward-102-a', 'ward-102-b', 'ward-102-c'].entries()) {
        await addPhoto(label);
        await expect(page.locator('#photoCount')).toHaveText(String(i + 1));
      }
      return 3;
    });
  });

  await step('cleaning, room 3 on another floor: QR opened by the phone camera app, three photos at once', async () => {
    await page.goto(`/s/${icu201.qrCode}`);
    await submitCleaning('ICU 201', async () => { await addPhoto('icu-201-a', 'icu-201-b', 'icu-201-c'); return 3; }, [meena]);
  });

  await step('the same room cannot be submitted twice for the same round', async () => {
    await page.goto(`/s/${ward101.qrCode}`);
    await expect(page.locator('#locName')).toHaveText('Ward 101');
    await pickRound(page, 'General');
    await expect(page.locator('#workerList input[name=workers]').first()).toBeVisible();
    await addPhoto('ward-101-again');
    await page.locator('#submitBtn').click();
    await confirm();
    // Saved on the phone first (outbox, owner OK 2026-12-07); the server's refusal follows.
    await expect(page.locator('#successView')).toContainText('Not Saved');
    await expect(page.locator('#sendStatus')).toContainText('already cleaned');
    // It waits in the phone's list until the supervisor removes it.
    await page.locator('#outboxBadge').click();
    await page.getByRole('button', { name: 'Remove' }).click();
    await confirm();
    await expect(page.locator('#outboxBadge')).toHaveCount(0);
    await page.locator('#outboxClose').click();
  });

  let ticket;
  await step('ticket: picks up one the admin raised and resolves it with a photo', async () => {
    ticket = await ok(await request.post('/api/tickets', { headers: auth(s.admin), data: { locationId: ward101.id, title: 'Spill near bed 4', priority: 'HIGH' } }));
    await menu('Tickets');
    await page.locator('.tk-card', { hasText: 'Spill near bed 4' }).click();
    await page.locator('#ticketActions').getByRole('button', { name: 'Pick Up This Ticket' }).click();
    await expect(page.getByText('Pick up this ticket from the pool?')).toBeVisible();
    await confirm();
    await page.locator('#resolvePhoto').setInputFiles(await photo('spill-fixed'));
    await page.locator('#resolveWorkerList label', { hasText: asha.name }).locator('input').check();
    await page.locator('#resolveNote').fill('Cleaned and dried');
    await page.locator('#resolveBtn').click();
    await expect(page.getByText('Mark this ticket as resolved?')).toBeVisible();
    await confirm();
    await toast('Ticket resolved');
    await expect(page.locator('#ticketActions')).toContainText('RESOLVED');
  });

  await step('My Work shows the three rooms and the ticket', async () => {
    await menu('My Work');
    await expect(page.locator('#sumClean')).toHaveText('3');
    for (const room of s.rooms) await expect(page.locator('#cleanList')).toContainText(room.name);
    await expect(page.locator('#ticketList')).toContainText('Spill near bed 4');
  });

  await step('clock-out, with the reason the app asks for before shift end', async () => {
    await menu('Attendance');
    for (const w of s.workers) {
      await row(w).getByRole('button', { name: 'Punch OUT' }).click();
      await expect(page.getByText(`This is an early Punch OUT for ${w.name}`)).toBeVisible();
      await page.locator('#_prmInput').fill('Test day finished');
      await page.locator('#_prmYes').click();
      await expect(page.getByText(`Punch OUT ${w.name}?`)).toBeVisible();
      await confirm();
      // The test day lasts minutes, so the hours are short: a clock-out no longer changes the
      // mark by itself, the supervisor is asked (owner 2026-12-30, W16).
      await expect(page.getByText(`${w.name} worked`)).toBeVisible();
      await page.getByRole('button', { name: 'Keep Present' }).click();
      await expect(row(w)).toContainText('Clocked Out');
    }
  });

  await step('the server holds what the phone showed', async () => {
    const h = { headers: auth(s.admin) };
    const records = (await ok(await request.get('/api/cleaning-records', h))).records;
    expect(records.map((r) => [r.location.name, r.images.length]).sort()).toEqual([['ICU 201', 3], ['Ward 101', 1], ['Ward 102', 3]]);
    expect((await ok(await request.get(`/api/tickets/${ticket.id}`, h))).status).toBe('RESOLVED');
  });

  expect(pageErrors).toEqual([]);
  const { record, consoleErrors, failedRequests } = await finish();
  console.log('Per screen (KB down / KB up):', JSON.stringify(record.map((r) => [r.step, r.kbDown, r.kbUp])));
  expect(consoleErrors, 'browser console errors').toEqual([]);

  // Failed requests the journey expects; anything else fails the test.
  const expected = (f) =>
    (f.status === 409 && f.url === '/api/cleaning-records' && f.step.startsWith('the same room cannot be submitted twice')) ||
    (f.status === 404 && f.url === '/api/locations/:id/schedule'); // a room without a schedule: bug C9
  expect(failedRequests.filter((f) => !expected(f)), 'unexpected failed requests').toEqual([]);

  // Data budget per screen (downloads), about twice what it uses today, to catch a
  // page that suddenly loads far more on a weak network. The first screen loads the
  // shared scripts and styles. Uploads are recorded; their budget comes with bug F1.
  for (const [i, r] of record.entries()) {
    expect.soft(r.kbDown, `downloaded KB on "${r.step}"`).toBeLessThanOrEqual(i === 0 ? 300 : 100);
  }
});

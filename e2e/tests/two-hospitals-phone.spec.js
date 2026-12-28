'use strict';

// One phone, two hospitals (owner's check on dev, 2026-12-28: a room QR gave "location not found").
// A phone keeps one supervisor sign-in. A QR or a page of another hospital must say so, not be
// treated as the signed-in hospital's. Also the Scan screen's date and its QR reader on Android.
const os = require('node:os');
const path = require('node:path');
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, todayIST, writeCameraFeed } = require('./helpers');

const CAMERA_FEED = path.join(os.tmpdir(), 'hk-e2e-two-hospitals.y4m');

test.use({
  ...devices['Pixel 7'],
  permissions: ['camera'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${CAMERA_FEED}`] },
  extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.60' },
});

// Hospital A (floor check-in off) and hospital B (floor check-in on, as new hospitals start).
let pair;
async function hospitals(request) {
  if (!pair) pair = { a: await setupHospital(request), b: await setupHospital(request, undefined, { floorCheckIn: true }) };
  return pair;
}

async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(new RegExp(`/${s.org.slug}/hk/supervisor-scan`));
}

test('a room QR of another hospital, opened with the phone camera, says whose it is', async ({ page, request }) => {
  const { a, b } = await hospitals(request);
  await signIn(page, a);

  await page.goto(`/s/${b.rooms[0].qrCode}`);
  await expect(page.getByText(`This QR is for ${b.org.name}.`)).toBeVisible();
  await expect(page.getByText(`This phone is signed in to ${a.org.name}`)).toBeVisible();
  await expect(page.getByText('Report an Issue')).toBeVisible(); // the visitor's page, under the note
  await expect(page).toHaveURL(/\/s\//);

  // A's own room still opens A's cleaning screen.
  await page.goto(`/s/${a.rooms[0].qrCode}`);
  // The cleaning screen of A: it opens with ?qr= and at once replaces it with the room (locationId=).
  await expect(page).toHaveURL(new RegExp(`/${a.org.slug}/hk/supervisor-clean\\?(qr|locationId)=`));
  await expect(page.locator('#locName')).toHaveText('Ward 101');
});

test('the in-app Scan names the other hospital, and the hospital wall still holds', async ({ page, request }) => {
  const { a, b } = await hospitals(request);
  await signIn(page, a);
  await page.evaluate((code) => window.lookupCode(code), b.rooms[0].qrCode);
  await expect(page.locator('.toast', { hasText: `This QR is for ${b.org.name}` }).last()).toBeVisible();

  const supToken = await page.evaluate(() => localStorage.getItem('sup_token'));
  const other = await request.get(`/api/locations/qr/${b.rooms[0].qrCode}`, { headers: auth(supToken) });
  expect(other.status()).toBe(404);
});

test('another hospital\'s supervisor pages show its sign-in, not the kept hospital\'s Scan', async ({ page, request }) => {
  const { a, b } = await hospitals(request);
  await signIn(page, a);

  await page.goto(`/${b.org.slug}/hk/supervisor-login`);
  await expect(page.locator('#email')).toBeVisible();
  await expect(page.getByText(`This phone is signed in to ${a.org.name}`)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/${b.org.slug}/hk/supervisor-login`));

  await page.goto(`/${b.org.slug}/hk/supervisor-scan`);
  await expect(page).toHaveURL(new RegExp(`/${b.org.slug}/hk/supervisor-login`));

  await signIn(page, b);
  await expect(page.locator('.topbar-brand')).toContainText(b.org.name);
});

test('a floor poster links to its own hospital, and its check-in button really checks in', async ({ page, request }) => {
  const { a, b } = await hospitals(request);
  const poster = `/a/${b.floors[1].qrCode}`;

  // Signed in to A: told so; the sign-in link is B's.
  await signIn(page, a);
  await page.goto(poster);
  await expect(page.getByText(`This phone is signed in to ${a.org.name}`)).toBeVisible();
  await expect(page.getByRole('link', { name: /Supervisor sign in/ })).toHaveAttribute('href', `/${b.org.slug}/hk/supervisor-login`);

  // Signed out of A (the phone keeps A's address): the sign-in link is still B's.
  await page.goto(`/${a.org.slug}/hk/supervisor-scan`);
  await page.evaluate(() => App.logoutSup());
  await expect(page).toHaveURL(/supervisor-login/);
  await page.goto(poster);
  await expect(page.getByRole('link', { name: /Supervisor sign in/ })).toHaveAttribute('href', `/${b.org.slug}/hk/supervisor-login`);

  // Signed in to B, own attendance marked: the poster's button opens Scan, which checks in.
  await signIn(page, b);
  const supToken = await page.evaluate(() => localStorage.getItem('sup_token'));
  const me = await (await request.get(`/api/attendance/my-worker?date=${todayIST()}`, { headers: auth(supToken) })).json();
  const marked = await request.post('/api/attendance/admin-edit-full', {
    headers: auth(b.admin),
    data: { workerId: me.worker.id, date: todayIST(), targetShift: 'GENERAL', status: 'PRESENT', editReason: 'e2e: supervisor present' }
  });
  expect(marked.ok(), await marked.text()).toBeTruthy();

  await page.goto(poster);
  await expect(page.getByRole('link', { name: /Open this floor/ })).toHaveAttribute('href', `/${b.org.slug}/hk/supervisor-attendance?qr=${b.floors[1].qrCode}`);
  await page.getByRole('link', { name: /Check in on this floor/ }).click();
  await expect(page).toHaveURL(new RegExp(`/${b.org.slug}/hk/supervisor-scan$`));
  await expect(page.locator('#locationCard h3')).toHaveText('Floor 2');
  await page.locator('#checkInSection').getByRole('button', { name: 'Check in on this floor' }).click();
  await expect(page.locator('.toast', { hasText: 'Checked in on Main Building → Floor 2' }).last()).toBeVisible();
  const { checkIns } = await (await request.get('/api/floor-check-ins/mine', { headers: auth(supToken) })).json();
  expect(checkIns.map((c) => [c.floorName, c.active])).toEqual([['Main Building → Floor 2', true]]);
});

test('the Scan screen left open past midnight asks for the new day', async ({ page, request }) => {
  const { a } = await hospitals(request);
  const day = todayIST();
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  await page.clock.install({ time: new Date(`${day}T23:58:00+05:30`) });
  await signIn(page, a);
  await page.clock.setSystemTime(new Date(`${next}T00:03:00+05:30`));
  const asked = page.waitForRequest((r) => r.url().includes('/api/attendance/my-worker?date='));
  await page.evaluate((code) => window.lookupCode(code), a.rooms[0].qrCode);
  expect(new URL((await asked).url()).searchParams.get('date')).toBe(next);
});

for (const [name, formats, detect] of [
  ['does not read QR codes', [], 'nothing'],
  ['fails', ['qr_code'], 'error'],
]) {
  test(`the in-app QR reader still reads a room when the phone's own detector ${name}`, async ({ page, request, baseURL }) => {
    const { a } = await hospitals(request);
    await writeCameraFeed(CAMERA_FEED, `${baseURL}/s/${a.rooms[0].qrCode}`);
    await page.addInitScript(({ formats, detect }) => {
      window.BarcodeDetector = class {
        static async getSupportedFormats() { return formats; }
        async detect() { if (detect === 'error') throw new Error('detector not ready'); return []; }
      };
    }, { formats, detect });
    await signIn(page, a);
    await page.locator('#startBtn').click();
    await expect(page.locator('#locationCard h3')).toHaveText('Ward 101');
  });
}

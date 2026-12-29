'use strict';

// Everyday work done the way a person does it, end to end, with what the person actually sees:
// the admin changes the logo, opens a room's QR card, the card's own picture (not a QR the test
// makes) is what the phone camera sees, the supervisor's Scan reads it, a round is saved with a
// photo, the admin sees that photo, and a visitor files a complaint from the same QR.
//
// It runs against the dev server after every deploy (playwright.dev.config.js) in its own demo
// hospital (demo-robot-hospital, seed-demo.js), so it never disturbs the hospitals people test by
// hand. On a PC and in CI it runs against the test app like every other journey.
// Written because the owner's first minutes on dev found the logo missing and a scan failing
// while every test passed: no test looked at the card a person prints and scans.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect, chromium, devices } = require('@playwright/test');

const ON_DEV = !!process.env.DEV_BASE_URL;
// helpers.js needs the app's own libraries; the dev check installs only Playwright.
const PASSWORD = ON_DEV ? process.env.DEMO_PASSWORD : require('./helpers').PASSWORD;
const SLUG = 'demo-robot-hospital';
const ADMIN = 'admin.robot@example.com';
const SUPERVISOR = 'supervisor1.robot@example.com';
const PHONE = devices['Pixel 7'];
const CAMERA_FEED = path.join(os.tmpdir(), `hk-dev-journey-${process.pid}.y4m`);

async function ok(response) {
  if (!response.ok()) throw new Error(`${new URL(response.url()).pathname} -> ${response.status()}`);
  return response.json();
}

// Signs in by API and hands the session to the page (the password never reaches a page, log or screenshot).
async function signIn(context, request, email, keys) {
  const data = await ok(await request.post('/api/auth/login', { data: { email, password: PASSWORD } }));
  await context.addInitScript(({ k, token, user, photoToken, slug }) => {
    localStorage.setItem(k.token, token);
    localStorage.setItem(k.user, JSON.stringify(user));
    if (photoToken) localStorage.setItem('photoToken', photoToken);
    localStorage.setItem('activeModule', 'hk');
    localStorage.setItem('orgSlug', slug);
    localStorage.setItem('orgName', user.orgName || '');
    if (user.orgLogoUrl) localStorage.setItem('orgLogoUrl', user.orgLogoUrl);
  }, { k: keys, token: data.token, user: data.user, photoToken: data.photoToken, slug: SLUG });
  return data.token;
}

// A plain picture made by the browser itself (the dev check installs nothing but Playwright).
async function picture(page, colour, w, h, type) {
  await page.setContent(`<div id="p" style="width:${w}px;height:${h}px;background:${colour}"></div>`);
  return page.locator('#p').screenshot({ type, ...(type === 'jpeg' ? { quality: 80 } : {}) });
}

test.use({ extraHTTPHeaders: ON_DEV ? {} : { 'X-Forwarded-For': '10.99.0.41' } });

test('everyday work on the real screens: logo, QR card, camera scan, round with photo, complaint', async ({ browser, request, baseURL }) => {
  test.setTimeout(300_000);

  // On a PC run alone, the demo hospitals (with this one) are built first, as on dev.
  if (!ON_DEV && !(await request.post('/api/auth/login', { data: { email: ADMIN, password: PASSWORD } })).ok()) {
    const appEnv = require('../playwright.config').webServer.find((s) => s.command === 'node index.js').env;
    const boot = await request.post('/api/auth/bootstrap', { data: { adminKey: appEnv.ADMIN_KEY, name: 'E2E Owner', email: 'owner@example.invalid', password: PASSWORD } });
    if (boot.status() !== 409) await ok(boot);
    execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'apps', 'api', 'scripts', 'seed-demo.js')],
      { env: { ...process.env, ...appEnv, DEMO_PASSWORD: PASSWORD, DEMO_DAYS: '3' }, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  // A logo in a colour no card theme uses, new on every run, so the check knows it is this run's logo.
  const hue = Math.floor(Math.random() * 40);
  const logoColour = [255, hue, 255];
  const admin = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const adminToken = await signIn(admin, request, ADMIN, { token: 'token', user: 'user' });
  // Set up like the live hospital: no floor check-in, no vacant rooms. A hospital made from now on
  // starts with both on (services/settings.js newHospitalDefault); floor-check-in.spec.js covers that.
  const { confirmToken } = await ok(await request.post('/api/settings/confirm-password', { headers: { Authorization: `Bearer ${adminToken}` }, data: { password: PASSWORD } }));
  for (const key of ['supervisor.floorCheckInRequired', 'cleaning.vacantRooms']) {
    await ok(await request.put(`/api/settings/${key}`, { headers: { Authorization: `Bearer ${adminToken}`, 'x-confirm-token': confirmToken }, data: { value: false } }));
  }
  const a = await admin.newPage();
  const problems = [];
  const watch = (page, who) => {
    page.on('pageerror', (e) => { if (e.message) problems.push(`${who}: script error: ${e.message}`); });
    page.on('response', (r) => { if (r.status() >= 500) problems.push(`${who}: ${r.status()} ${new URL(r.url()).pathname}`); });
  };
  watch(a, 'admin');
  const logoPng = await picture(a, `rgb(${logoColour.join(',')})`, 240, 240, 'png');

  let logoUrl;
  await test.step('admin: Settings → Hospital details → Change logo (password asked again)', async () => {
    await a.goto(`/${SLUG}/hk/admin-settings`);
    await expect(a.locator('#hdLogoBtn')).toBeVisible();
    await a.locator('#hdLogoFile').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: logoPng });
    await a.locator('#stPassword').fill(PASSWORD);
    await a.locator('#stSave').click();
    await expect(a.locator('.toast', { hasText: 'Logo saved' }).last()).toBeVisible();
    logoUrl = (await ok(await request.get(`/api/org/${SLUG}`))).logoUrl;
    expect(logoUrl, 'the hospital has a logo').toMatch(/^\/images\/uploads\//);
    await expect(a.locator('#hdLogo img'), 'the Settings page shows the new logo').toHaveAttribute('src', new RegExp(path.basename(logoUrl)));
  });

  await test.step('admin: the top bar shows the new logo on the next screen', async () => {
    await a.goto(`/${SLUG}/hk/admin-dashboard`);
    const img = a.locator('.topbar-brand img');
    await expect(img).toHaveAttribute('src', new RegExp(path.basename(logoUrl)));
    await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth), { message: 'the logo picture loads' }).toBeGreaterThan(0);
  });

  const locations = await ok(await request.get('/api/locations', { headers: { Authorization: `Bearer ${adminToken}` } }));
  // A room nobody cleaned today: a room is cleaned once per round, and this runs after every deploy.
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const done = await ok(await request.get(`/api/cleaning-records?from=${today}&to=${today}&limit=100`, { headers: { Authorization: `Bearer ${adminToken}` } }));
  const cleaned = new Set(done.records.map((r) => r.locationId));
  const room = (locations.locations || locations).find((l) => l.type === 'ROOM' && l.isActive !== false && !cleaned.has(l.id));
  test.skip(!room, 'every robot room was already cleaned today (more runs than rooms); runs again tomorrow');

  // Reads the card the admin sees: the QR inside it (decoded by the app's own QR reader) and
  // how much of the logo's colour is on it.
  const readCard = (page, selector) => page.evaluate(async ({ selector, logoColour }) => {
    if (!window.jsQR) await new Promise((ok2, fail) => { const s = document.createElement('script'); s.src = '/js/jsQR.min.js'; s.onload = ok2; s.onerror = fail; document.head.appendChild(s); });
    const img = document.querySelector(selector);
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height);
    let logoPixels = 0;
    for (let i = 0; i < d.data.length; i += 4) {
      if (Math.abs(d.data[i] - logoColour[0]) < 12 && Math.abs(d.data[i + 1] - logoColour[1]) < 12 && Math.abs(d.data[i + 2] - logoColour[2]) < 12) logoPixels++;
    }
    const qr = window.jsQR(d.data, d.width, d.height);
    return { qr: qr && qr.data, logoPixels, width: c.width, height: c.height };
  }, { selector, logoColour });

  let cardSrc;
  await test.step('admin: Locations → the room\'s QR card shows the logo, and its QR opens that room', async () => {
    await a.goto(`/${SLUG}/hk/admin-locations`);
    const btn = a.locator(`[data-action="qr"][data-id="${room.id}"]`);
    if (!(await btn.isVisible())) await a.getByText(room.name, { exact: true }).first().scrollIntoViewIfNeeded();
    await btn.click();
    const cardImg = a.locator('#qrCardPreview img');
    await expect(cardImg).toBeVisible({ timeout: 30_000 });
    const card = await readCard(a, '#qrCardPreview img');
    expect(card.qr, 'the QR on the card').toBe(`${baseURL}/s/${room.qrCode}`);
    expect(card.logoPixels, 'the new logo is drawn on the card').toBeGreaterThan(500);
    cardSrc = await cardImg.evaluate((el) => {
      const c = document.createElement('canvas'); c.width = el.naturalWidth; c.height = el.naturalHeight;
      c.getContext('2d').drawImage(el, 0, 0); return c.toDataURL('image/png');
    });
  });

  await test.step('admin: QR Print → the room cards show the logo, and their QR opens that room', async () => {
    await a.goto(`/${SLUG}/hk/admin-qr-print`);
    await expect(a.locator('#generateBtn')).toBeEnabled({ timeout: 30_000 });
    await a.locator('#generateBtn').click();
    const first = a.locator('#roomGrid img').first();
    await expect(first).toBeVisible({ timeout: 60_000 });
    const card = await readCard(a, '#roomGrid img');
    expect(card.qr, 'the QR on the printed card').toMatch(new RegExp(`^${baseURL.replace(/[.]/g, '\\.')}/s/[A-Z0-9_-]+$`));
    expect(card.logoPixels, 'the new logo is drawn on the printed card').toBeGreaterThan(500);
  });

  // The phone's camera sees the card from the Locations page (grey picture, as helpers.writeCameraFeed).
  await test.step('the phone camera is pointed at that card', async () => {
    const W = 1280, H = 720;
    const luma = await a.evaluate(async ({ src, W, H }) => {
      const img = new Image(); img.src = src; await img.decode();
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
      const s = Math.min(W / img.width, H / img.height);
      ctx.drawImage(img, (W - img.width * s) / 2, (H - img.height * s) / 2, img.width * s, img.height * s);
      const d = ctx.getImageData(0, 0, W, H).data;
      const out = new Uint8Array(W * H);
      for (let i = 0; i < W * H; i++) out[i] = Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]);
      let bin = ''; for (let i = 0; i < out.length; i += 8192) bin += String.fromCharCode.apply(null, out.subarray(i, i + 8192));
      return btoa(bin);
    }, { src: cardSrc, W, H });
    const frame = Buffer.concat([Buffer.from('FRAME\n'), Buffer.from(luma, 'base64'), Buffer.alloc((W * H) / 2, 128)]);
    fs.writeFileSync(CAMERA_FEED, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array(10).fill(frame)]));
  });

  const phoneBrowser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${CAMERA_FEED}`] });
  try {
    const phone = await phoneBrowser.newContext({ ...PHONE, baseURL, permissions: ['camera'], timezoneId: 'Asia/Kolkata', locale: 'en-IN', ...(ON_DEV ? {} : { extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.42' } }) });
    await signIn(phone, request, SUPERVISOR, { token: 'sup_token', user: 'sup_user' });
    const p = await phone.newPage();
    watch(p, 'supervisor');

    await test.step('supervisor: the phone shows the hospital\'s new logo', async () => {
      await p.goto(`/${SLUG}/hk/supervisor-scan`);
      const img = p.locator(`img[src*="${path.basename(logoUrl)}"]`).first();
      await expect(img).toBeVisible();
      await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth), { message: 'the logo picture loads on the phone' }).toBeGreaterThan(0);
    });

    await test.step('supervisor: Scan → the camera reads the card → the room is found', async () => {
      await p.locator('#startBtn').click();
      await expect(p.locator('#locationCard')).toContainText(room.name, { timeout: 30_000 });
      await expect(p.locator('.toast', { hasText: 'Location found' }).last()).toBeVisible();
    });

    await test.step('supervisor: saves a cleaning round with a photo', async () => {
      await p.goto(`/${SLUG}/hk/supervisor-clean?locationId=${room.id}&name=${encodeURIComponent(room.name)}${room.parentId ? `&floorId=${room.parentId}` : ''}`);
      await expect(p.locator('#locName')).toHaveText(room.name);
      // The round the screen picks for the current time, as a person leaves it.
      await expect.poll(() => p.locator('#shift').inputValue(), { message: 'a round is chosen for now' }).not.toBe('');
      const photoJpg = await picture(await phone.newPage(), '#2a7f62', 800, 600, 'jpeg');
      await p.locator('#photoInput').setInputFiles({ name: 'room.jpg', mimeType: 'image/jpeg', buffer: photoJpg });
      await expect(p.locator('#photoCount')).toHaveText('1');
      const firstWorker = p.locator('#workerList input[name=workers]').first();
      // The worker list arrives after the page: wait for it, as a person does (first try on 29 Dec ticked nobody).
      await expect(firstWorker, 'the worker list has loaded').toBeVisible({ timeout: 15_000 });
      await firstWorker.check();
      await p.locator('#submitBtn').click();
      await expect(p.locator('#formError'), 'no message on the form').toBeHidden();
      await p.locator('#_cfmYes').click();
      await expect(p.locator('#successView .success-title')).toHaveText('Cleaning Saved!', { timeout: 60_000 });
      await expect(p.locator('#successDetails')).toContainText('Photos uploaded: 1 of 1');
    });

    await test.step('supervisor: the phone camera app on the same QR opens that room\'s cleaning screen', async () => {
      await p.goto(`/s/${room.qrCode}`);
      await expect(p).toHaveURL(/supervisor-clean/);
      await expect(p.locator('#locName')).toHaveText(room.name);
    });

    await test.step('admin: Cleaning records show the round with its photo', async () => {
      await a.goto(`/${SLUG}/hk/admin-cleaning`);
      const photo = a.locator('img[src*="/api/images/"]').first();
      await expect(a.locator('body')).toContainText(room.name);
      await expect(photo).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => photo.evaluate((el) => el.complete && el.naturalWidth), { message: 'a photo opens' }).toBeGreaterThan(0);
    });

    await test.step('visitor (phone, nobody signed in): the same QR opens the complaint form for that room', async () => {
      const visitor = await phoneBrowser.newContext({ ...PHONE, baseURL, timezoneId: 'Asia/Kolkata', locale: 'en-IN' });
      const v = await visitor.newPage();
      watch(v, 'visitor');
      await v.goto(`/s/${room.qrCode}`);
      await expect(v.locator('body')).toContainText(room.name);
      await expect(v.locator('body')).not.toContainText(/Location Not Found|Invalid QR/i);
      await visitor.close();
    });
  } finally {
    await phoneBrowser.close();
    fs.rmSync(CAMERA_FEED, { force: true });
  }
  await admin.close();
  expect(problems, 'script errors or server errors on the way').toEqual([]);
});

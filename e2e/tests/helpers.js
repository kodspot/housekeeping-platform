'use strict';

const fs = require('node:fs');
const path = require('node:path');
// sharp and qrcode are the app's own libraries; reuse them so test photos and QR codes are real.
const fromApp = (name) => require(require.resolve(name, { paths: [path.join(__dirname, '..', '..', 'apps', 'api')] }));
const sharp = fromApp('sharp');
const QRCode = fromApp('qrcode');

const PASSWORD = 'Test-pass-1234';
const auth = (token) => ({ Authorization: `Bearer ${token}` });

// Today's date in India, the day the app files attendance and cleaning under.
const todayIST = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
// Minutes since midnight in India, right now.
const minutesIST = () => { const d = new Date(Date.now() + 5.5 * 60 * 60 * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

// A real JPEG with the label written on it, as a file a test can upload.
async function photo(label, width = 1200, height = 900) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#2a7f62"/>
    <text x="50%" y="50%" font-size="${Math.round(width / 12)}" fill="#fff" text-anchor="middle">${label}</text></svg>`;
  return { name: `${label}.jpg`, mimeType: 'image/jpeg', buffer: await sharp(Buffer.from(svg)).jpeg().toBuffer() };
}

// Playwright's multipart option takes one value per name; FormData allows several photos.
function form(fields, photos = []) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  for (const p of photos) fd.append('image', new File([p.buffer], p.name, { type: p.mimeType }));
  return fd;
}

// Fails with the server's own error text, so a broken step explains itself.
async function ok(response) {
  if (!response.ok()) throw new Error(`${response.url()} -> ${response.status()} ${await response.text()}`);
  return response.headers()['content-type']?.includes('json') ? response.json() : response.body();
}

// Signs in a user the owner made. Such a user chooses their own password first (M35); the tests
// keep the same one. Returns the login to use.
async function firstSignIn(request, email) {
  const first = await ok(await request.post('/api/auth/login', { data: { email, password: PASSWORD } }));
  if (!first.user.mustChangePassword) return first.token;
  const changed = await ok(await request.patch('/api/auth/password', { headers: auth(first.token), data: { currentPassword: PASSWORD, newPassword: PASSWORD } }));
  // Settings refuses a password check made in the same second as a password change, so the next
  // step starts in the next second. A person never reaches Settings that fast.
  await new Promise((r) => setTimeout(r, 1010 - (Date.now() % 1000)));
  return changed.token;
}

// A fresh hospital of its own for one test file: owner login, hospital in "semi"
// attendance mode, admin, one work shift, a building with two floors and three
// rooms, three workers and a supervisor. `shift` sets the work shift's hours.
// New hospitals start with floor check-in on (owner decision 2026-12-07). The journeys here test
// other things, so it is switched off (as for the live hospital) unless opts.floorCheckIn is true.
async function setupHospital(request, shift = { startHour: 0, startMin: 0, endHour: 23, endMin: 59 }, opts = {}) {
  const run = Date.now().toString(36) + Math.random().toString(36).slice(2, 5); // unique names if the database is reused
  const s = { run, password: PASSWORD };
  const key = process.env.E2E_ADMIN_KEY;
  let res = await request.post('/api/auth/bootstrap', { data: { adminKey: key, name: 'E2E Owner', email: 'owner@example.invalid', password: PASSWORD } });
  if (res.status() === 409) res = await request.post('/api/auth/login', { data: { adminKey: key } }); // owner already exists
  s.owner = (await ok(res)).token;

  s.org = await ok(await request.post('/api/superadmin/organizations', { headers: auth(s.owner), data: { name: `E2E Hospital ${run}` } }));
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'semi' } }));
  s.adminEmail = `admin-${run}@example.invalid`;
  await ok(await request.post(`/api/superadmin/organizations/${s.org.id}/admins`, { headers: auth(s.owner), data: { name: 'E2E Admin', email: s.adminEmail, password: PASSWORD } }));
  s.admin = await firstSignIn(request, s.adminEmail);
  const h = { headers: auth(s.admin) };
  // The same for vacant rooms (owner decision 2026-12-23): on for new hospitals, off here unless opts.vacantRooms.
  const { confirmToken } = await ok(await request.post('/api/settings/confirm-password', { ...h, data: { password: PASSWORD } }));
  const setTo = async (key, value) => ok(await request.put(`/api/settings/${key}`, { headers: { ...auth(s.admin), 'x-confirm-token': confirmToken }, data: { value } }));
  const switchOff = (key) => setTo(key, false);
  // opts.live: every setting as for a hospital that worked before the settings arrived, in mode
  // Advanced (no clock times asked for). Otherwise clock times are kept, as for a new hospital.
  await setTo('attendance.workerQr', true);
  if (opts.live) {
    await switchOff('attendance.clockTimes');
    await setTo('attendance.offCounting', 'CLASSIC');
    await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'advanced', enabledModules: ['hk', 'nursing', 'complaints'] } }));
  }
  if (!opts.floorCheckIn) await switchOff('supervisor.floorCheckInRequired');
  if (!opts.vacantRooms) await switchOff('cleaning.vacantRooms');

  s.workShift = await ok(await request.post('/api/work-shifts', { ...h, data: { name: 'Day shift', ...shift, isDefault: true } }));

  const loc = async (name, type, parentId) => ok(await request.post('/api/locations', { ...h, data: { name, type, parentId } }));
  const building = await loc('Main Building', 'BUILDING');
  s.floors = [await loc('Floor 1', 'FLOOR', building.id), await loc('Floor 2', 'FLOOR', building.id)];
  s.rooms = [await loc('Ward 101', 'ROOM', s.floors[0].id), await loc('Ward 102', 'ROOM', s.floors[0].id), await loc('ICU 201', 'ROOM', s.floors[1].id)];

  s.workers = [];
  for (const name of ['Asha', 'Ravi', 'Meena']) {
    s.workers.push(await ok(await request.post('/api/workers', { ...h, data: { name: `${name} ${run}`, workShiftId: s.workShift.id } })));
  }
  s.supName = `Supervisor ${run}`;
  s.supEmail = `sup-${run}@example.invalid`;
  await ok(await request.post('/api/supervisors', { ...h, data: { name: s.supName, email: s.supEmail, password: PASSWORD } }));
  return s;
}

// Writes a short video of a QR code. Chromium plays it as the phone's camera
// (--use-file-for-fake-video-capture), so the page's own scanner reads a real code.
async function writeCameraFeed(file, qrText, W = 640, H = 480) {
  const qr = await QRCode.toBuffer(qrText, { width: 360, margin: 3 });
  const luma = await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
    .composite([{ input: qr, gravity: 'centre' }]).toColourspace('b-w').raw().toBuffer();
  if (luma.length !== W * H) throw new Error(`camera feed: expected ${W * H} grey pixels, got ${luma.length}`);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, Buffer.alloc((W * H) / 2, 128)]); // grey picture: flat colour planes
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array(10).fill(frame)]));
}

// A 12-megapixel JPEG with real-photo-like detail (noise), optionally with an EXIF rotation.
async function cameraPhoto(name, orientation) {
  const noise = await sharp({ create: { width: 1000, height: 750, channels: 3, background: '#7a8f6a', noise: { type: 'gaussian', mean: 128, sigma: 40 } } }).png().toBuffer();
  let img = sharp(noise).resize(4000, 3000, { kernel: 'cubic' }).jpeg({ quality: 92 });
  if (orientation) img = img.withMetadata({ orientation });
  return { name, mimeType: 'image/jpeg', buffer: await img.toBuffer() };
}

// Reports the size of every form the page uploads (photos included). Chrome reports 0
// bytes for file uploads through its own request sizes, so the page's fetch is wrapped and
// the form's parts are added up. Call before the first page.goto().
async function trackUploads(page, onUpload) {
  await page.exposeFunction('__recordUpload', onUpload);
  await page.addInitScript(() => {
    const realFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        const body = init && init.body;
        if (body instanceof FormData) {
          let bytes = 0;
          for (const [, v] of body.entries()) bytes += v instanceof Blob ? v.size : String(v).length;
          window.__recordUpload(typeof input === 'string' ? input : input.url, bytes);
        }
      } catch (e) { /* measuring must never break the page */ }
      return realFetch.apply(this, arguments);
    };
  });
}

// Watches a journey screen by screen: which API calls each step makes, how many bytes
// the phone downloads, a screenshot per step, and every browser console error. Steps
// run through step() instead of test.step(); finish() attaches the record to the report.
async function watchScreens(page, test, testInfo) {
  const screens = [];
  const consoleErrors = [];
  let current = null;
  const failedRequests = [];
  // Chrome logs every 4xx/5xx response as a console error without its address; those are
  // recorded as failedRequests with the address instead, so tests can allow intended ones.
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) consoleErrors.push(`${current ? current.name : 'before first step'}: ${m.text()}`); });
  page.on('response', (r) => { if (r.status() >= 400) failedRequests.push({ step: current ? current.name : 'before first step', status: r.status(), url: new URL(r.url()).pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id') }); });
  page.on('requestfinished', async (req) => {
    const screen = current;
    if (!screen) return;
    const sizes = await req.sizes().catch(() => null);
    screen.bytes += sizes ? sizes.responseBodySize + sizes.responseHeadersSize : 0;
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) {
      // Ids and dates become placeholders, so the record lists endpoints, not values.
      const p = url.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id').replace(/\d{4}-\d{2}-\d{2}/g, ':date');
      screen.api.add(`${req.method()} ${p}`);
    }
  });
  await trackUploads(page, (url, bytes) => { if (current) current.upBytes += bytes; });
  async function step(name, fn) {
    return test.step(name, async () => {
      current = { name, api: new Set(), bytes: 0, upBytes: 0 };
      screens.push(current);
      await fn();
      await page.waitForLoadState('networkidle').catch(() => {});
      await testInfo.attach(`screen ${screens.length}: ${name}`, { body: await page.screenshot(), contentType: 'image/png' });
    });
  }
  async function finish() {
    current = null;
    const record = screens.map((x) => ({ step: x.name, kbDown: Math.round(x.bytes / 1024), kbUp: Math.round(x.upBytes / 1024), api: [...x.api].sort() }));
    await testInfo.attach('screens.json', { body: JSON.stringify(record, null, 2), contentType: 'application/json' });
    return { record, consoleErrors, failedRequests };
  }
  return { step, finish };
}

// Pick a round on the cleaning form. The list slides open (css csSlideIn); a click that finds it still
// moving is retried, and Playwright's 4th try scrolls the option with scrollIntoView({block:'start'}).
// Any page scroll closes the list (custom-select.js), so that click lands behind it. Wait for the slide.
async function pickRound(page, name) {
  await page.locator('.cs-wrap:has(#shift) .cs-trigger').click();
  const list = page.locator('#cs-list-shift');
  await list.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await list.locator('.cs-option', { hasText: name }).click();
}

module.exports = { PASSWORD, auth, todayIST, minutesIST, photo, form, ok, firstSignIn, setupHospital, writeCameraFeed, sharp, watchScreens, trackUploads, cameraPhoto, pickRound };

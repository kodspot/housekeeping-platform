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

// A fresh hospital of its own for one test file: owner login, hospital in "semi"
// attendance mode, admin, one work shift, a building with two floors and three
// rooms, three workers and a supervisor. `shift` sets the work shift's hours.
async function setupHospital(request, shift = { startHour: 0, startMin: 0, endHour: 23, endMin: 59 }) {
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
  s.admin = (await ok(await request.post('/api/auth/login', { data: { email: s.adminEmail, password: PASSWORD } }))).token;
  const h = { headers: auth(s.admin) };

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
async function writeCameraFeed(file, qrText) {
  const W = 640, H = 480;
  const qr = await QRCode.toBuffer(qrText, { width: 360, margin: 3 });
  const luma = await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
    .composite([{ input: qr, gravity: 'centre' }]).toColourspace('b-w').raw().toBuffer();
  if (luma.length !== W * H) throw new Error(`camera feed: expected ${W * H} grey pixels, got ${luma.length}`);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, Buffer.alloc((W * H) / 2, 128)]); // grey picture: flat colour planes
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array(10).fill(frame)]));
}

module.exports = { PASSWORD, auth, todayIST, minutesIST, photo, form, ok, setupHospital, writeCameraFeed, sharp };

'use strict';

// One full working day in a hospital, start to finish, through the same server
// calls the pages make. Every step uses data this test created itself.
const { test, expect } = require('@playwright/test');
const { auth, todayIST, photo, form, ok, sharp } = require('./helpers');

test.describe.configure({ mode: 'serial' });

const run = Date.now().toString(36); // keeps names unique if the database is reused
const PASSWORD = 'Test-pass-1234';
const day = todayIST();
const s = {}; // what earlier steps created: tokens, ids
const at = (hhmm) => new Date(`${day}T${hhmm}:00+05:30`).toISOString(); // a time today, in India

test('setup: owner creates a hospital and its admin', async ({ request }) => {
  const key = process.env.E2E_ADMIN_KEY;
  let res = await request.post('/api/auth/bootstrap', { data: { adminKey: key, name: 'E2E Owner', email: 'owner@example.invalid', password: PASSWORD } });
  if (res.status() === 409) res = await request.post('/api/auth/login', { data: { adminKey: key } }); // database reused
  s.owner = (await ok(res)).token;

  s.org = await ok(await request.post('/api/superadmin/organizations', { headers: auth(s.owner), data: { name: `E2E Hospital ${run}` } }));
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'semi' } }));
  s.adminEmail = `admin-${run}@example.invalid`;
  await ok(await request.post(`/api/superadmin/organizations/${s.org.id}/admins`, { headers: auth(s.owner), data: { name: 'E2E Admin', email: s.adminEmail, password: PASSWORD } }));
});

test('setup: admin adds a work shift, rooms on two floors, workers and a supervisor', async ({ request }) => {
  s.admin = (await ok(await request.post('/api/auth/login', { data: { email: s.adminEmail, password: PASSWORD } }))).token;
  const h = { headers: auth(s.admin) };

  s.workShift = await ok(await request.post('/api/work-shifts', { ...h, data: { name: 'Day shift', startHour: 0, startMin: 0, endHour: 23, endMin: 59, isDefault: true } }));

  const loc = async (name, type, parentId) => ok(await request.post('/api/locations', { ...h, data: { name, type, parentId } }));
  const building = await loc('Main Building', 'BUILDING');
  const floor1 = await loc('Floor 1', 'FLOOR', building.id);
  const floor2 = await loc('Floor 2', 'FLOOR', building.id);
  s.rooms = [await loc('Ward 101', 'ROOM', floor1.id), await loc('Ward 102', 'ROOM', floor1.id), await loc('ICU 201', 'ROOM', floor2.id)];

  s.workers = [];
  for (const name of ['Asha', 'Ravi', 'Meena']) {
    s.workers.push(await ok(await request.post('/api/workers', { ...h, data: { name: `${name} ${run}`, workShiftId: s.workShift.id } })));
  }
  s.supEmail = `sup-${run}@example.invalid`;
  await ok(await request.post('/api/supervisors', { ...h, data: { name: `Supervisor ${run}`, email: s.supEmail, password: PASSWORD } }));
  s.sup = (await ok(await request.post('/api/auth/login', { data: { email: s.supEmail, password: PASSWORD } }))).token;
});

test('morning: supervisor marks attendance and punches the workers in', async ({ request }) => {
  const h = { headers: auth(s.sup) };
  const workerIds = s.workers.map((w) => w.id);
  await ok(await request.post('/api/attendance/bulk', { ...h, data: { date: day, shift: 'GENERAL', records: workerIds.map((workerId) => ({ workerId, status: 'PRESENT' })) } }));
  // Fixed clock-in and clock-out times, so the result is the same whatever hour the test runs.
  const punched = await ok(await request.post('/api/time-punch/bulk', { ...h, data: { date: day, shift: 'GENERAL', punchType: 'IN', workerIds, punchTime: at('00:05') } }));
  expect(punched.punchCount).toBe(3);

  const today = await ok(await request.get('/api/attendance/today', h));
  expect(today.present).toBe(3);
});

test('cleaning: one photo, three photos, and a room on another floor', async ({ request }) => {
  const h = { headers: auth(s.sup) };
  const submit = async (room, workers, photos) => ok(await request.post('/api/cleaning-records', {
    ...h, multipart: form({ locationId: room.id, shift: 'GENERAL', workerIds: workers.map((w) => w.id) }, photos),
  }));

  const one = await submit(s.rooms[0], [s.workers[0]], [await photo('ward-101')]);
  expect(one.images).toHaveLength(1);

  const three = await submit(s.rooms[1], s.workers.slice(0, 2), [await photo('ward-102-a'), await photo('ward-102-b', 900, 1600), await photo('ward-102-c', 3000, 2000)]);
  expect(three.images).toHaveLength(3);

  const otherFloor = await submit(s.rooms[2], [s.workers[2]], [await photo('icu-201')]);
  expect(otherFloor.images).toHaveLength(1);

  // The stored photo comes back as a shrunk WebP (kept small for slow hospital networks).
  s.photoUrl = three.images[2].imageUrl;
  const img = await request.get(`/api${s.photoUrl}?token=${s.sup}`);
  expect(img.headers()['content-type']).toBe('image/webp');
  const meta = await sharp(await img.body()).metadata();
  expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(800);

  // The same room cannot be submitted twice for the same round on the same day.
  const again = await request.post('/api/cleaning-records', { ...h, multipart: form({ locationId: s.rooms[0].id, shift: 'GENERAL', workerIds: [s.workers[0].id] }, [await photo('again')]) });
  expect(again.status()).toBe(409);

  // A record with no photo is refused.
  const noPhoto = await request.post('/api/cleaning-records', { ...h, multipart: form({ locationId: s.rooms[0].id, shift: 'MORNING', workerIds: [s.workers[0].id] }) });
  expect(noPhoto.status()).toBe(400);
});

test('breaks: tea break and lunch break start and end', async ({ request }) => {
  const h = { headers: auth(s.sup) };
  const workerIds = s.workers.map((w) => w.id);
  for (const breakName of ['Tea Break', 'Lunch Break']) {
    for (const action of ['start', 'end']) {
      await ok(await request.post('/api/time-punch/break', { ...h, data: { date: day, shift: 'GENERAL', breakName, action, workerIds } }));
    }
  }
  // A break that is already finished cannot be started again.
  const repeat = await request.post('/api/time-punch/break', { ...h, data: { date: day, shift: 'GENERAL', breakName: 'Tea Break', action: 'start', workerIds } });
  expect(repeat.status()).toBe(400);
});

test('tickets: admin raises one, supervisor picks it up and resolves it with a photo', async ({ request }) => {
  const ticket = await ok(await request.post('/api/tickets', { headers: auth(s.admin), data: { locationId: s.rooms[0].id, title: 'Spill near bed 4', priority: 'HIGH' } }));
  expect(ticket.status).toBe('OPEN');

  const h = { headers: auth(s.sup) };
  expect((await ok(await request.post(`/api/tickets/${ticket.id}/pickup`, h))).status).toBe('IN_PROGRESS');
  const resolved = await ok(await request.post(`/api/tickets/${ticket.id}/resolve`, { ...h, multipart: form({ note: 'Cleaned and dried' }, [await photo('spill-fixed')]) }));
  expect(resolved.status).toBe('RESOLVED');
  expect(resolved.resolvedImageUrl).toBeTruthy();
});

test('evening: supervisor punches the workers out and the day shows them present', async ({ request }) => {
  const h = { headers: auth(s.sup) };
  const out = await ok(await request.post('/api/time-punch/bulk', { ...h, data: { date: day, shift: 'GENERAL', punchType: 'OUT', workerIds: s.workers.map((w) => w.id), punchTime: at('23:50') } }));
  expect(out.punchCount).toBe(3);
  expect(out.recalculated).toBe(3);
  expect((await ok(await request.get('/api/attendance/today', h))).present).toBe(3);

  const records = await ok(await request.get('/api/cleaning-records', h));
  expect(JSON.stringify(records)).toContain('ICU 201');
});

test('privacy: another hospital cannot open this hospital\'s photos or records', async ({ request }) => {
  const other = await ok(await request.post('/api/superadmin/organizations', { headers: auth(s.owner), data: { name: `E2E Other Hospital ${run}` } }));
  const email = `other-admin-${run}@example.invalid`;
  await ok(await request.post(`/api/superadmin/organizations/${other.id}/admins`, { headers: auth(s.owner), data: { name: 'Other Admin', email, password: PASSWORD } }));
  const token = (await ok(await request.post('/api/auth/login', { data: { email, password: PASSWORD } }))).token;

  expect((await request.get(`/api${s.photoUrl}?token=${token}`)).status()).toBe(403);
  expect((await request.get(`/api${s.photoUrl}`)).status()).toBe(401);
  expect(JSON.stringify(await ok(await request.get('/api/cleaning-records', { headers: auth(token) })))).not.toContain('ICU 201');
  expect(JSON.stringify(await ok(await request.get('/api/workers', { headers: auth(token) })))).not.toContain(run);
});

test('browser: admin signs in on the real login page and reaches the dashboard', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(`/${s.org.slug}/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();

  await expect(page).toHaveURL(/admin-dashboard/);
  await expect(page.getByText(`E2E Hospital ${run}`).first()).toBeVisible();
  expect(pageErrors).toEqual([]);
});

'use strict';

// Master plan M49 (Phase 4): a new hospital is set up the way the owner and its admin do it,
// on the real screens only: the super admin's New Organization and New Admin forms, 150 rooms
// and 40 workers through the paste forms, a work shift, a supervisor and a cleaning schedule,
// then the supervisor's first cleaning on a phone. The hospital keeps every new-hospital
// default (floor check-in on), so the supervisor marks own attendance and checks in on the
// floor first. The admin's "Getting started" checklist (M45) follows along and goes away at
// the end. The API is only read: to check results and for the codes printed on QR posters.
const { test, expect, devices } = require('@playwright/test');
const fs = require('node:fs');
const { PASSWORD, auth, ok, photo, pickRound } = require('./helpers');

test.use({
  permissions: ['camera'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }, // Chrome's moving test picture
  extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.45' },
});

// The pages dress <select> boxes up (custom-select.js); choose an option by its text as that widget does.
const choose = (page, id, text) => page.evaluate(([i, t]) => {
  const el = document.getElementById(i);
  const opt = [...el.options].find((o) => o.textContent.trim() === t);
  if (!opt) throw new Error(`${i}: no option "${t}" in ${[...el.options].map((o) => o.textContent).join(' | ')}`);
  el.value = opt.value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, [id, text]);

test('a new hospital from "New Organization" to its first cleaning, on the real screens', async ({ page, browser, request, baseURL }, testInfo) => {
  test.setTimeout(240_000);
  const run = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const name = `Day One Hospital ${run}`;
  const slug = `day-one-hospital-${run}`;
  const adminEmail = `admin-${run}@example.invalid`;
  const supEmail = `sup-${run}@example.invalid`;
  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); }); // `throw ''` stops a redirecting page
  const toast = (p, text) => expect(p.locator('.toast', { hasText: text }).last()).toBeVisible();
  const steps = () => page.locator('#onboardingList .onb-step');

  // Done once on the server when the app is installed, outside the app's screens.
  const boot = await request.post('/api/auth/bootstrap', { data: { adminKey: process.env.E2E_ADMIN_KEY, name: 'E2E Owner', email: 'owner@example.invalid', password: PASSWORD } });
  expect([200, 201, 409]).toContain(boot.status());

  await test.step('owner: New Organization and its admin, on the super admin screen', async () => {
    await page.goto('/superadmin-login');
    await page.locator('#adminKey').fill(process.env.E2E_ADMIN_KEY);
    await page.locator('#saBtn').click();
    await expect(page).toHaveURL(/superadmin-dashboard/);
    await page.getByRole('button', { name: '+ New Organization' }).click();
    await page.locator('#orgName').fill(name);
    await expect(page.locator('#orgSlug')).toHaveValue(slug);
    await choose(page, 'orgType', 'Hospital');
    await page.locator('#orgForm button[type=submit]').click();
    await toast(page, 'Organization created');

    await page.locator('.sa-tab[data-tab="admins"]').click();
    await page.getByRole('button', { name: '+ New Admin' }).click();
    await choose(page, 'adminOrg', name);
    await page.locator('#adminName').fill('Day One Admin');
    await page.locator('#adminEmail').fill(adminEmail);
    await page.locator('#adminPw').fill(PASSWORD);
    await page.locator('#adminForm button[type=submit]').click();
    await toast(page, 'Admin created successfully');
  });

  await test.step('admin: signs in and sees the checklist, rooms first', async () => {
    await page.evaluate(() => localStorage.clear());
    await page.goto(`/${slug}/hk/admin-login`);
    await page.locator('#email').fill(adminEmail);
    await page.locator('#password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign In' }).click();
    // The owner set this password, so the admin chooses their own first (M35).
    await expect(page.getByText('Choose your own to continue')).toBeVisible();
    await page.locator('#newPassword').fill(PASSWORD + '-own');
    await page.locator('#newPassword2').fill(PASSWORD + '-own');
    await page.locator('#pwBtn').click();
    await expect(page).toHaveURL(/admin-dashboard/);
    await expect(page.locator('#onboardingCard')).toBeVisible();
    await expect(steps()).toHaveCount(6); // work shift asked (floor check-in on); floor posters join once the hospital has floors
    await expect(page.locator('.onb-next')).toContainText('Add rooms');
  });
  const admin = await page.evaluate(() => localStorage.getItem('token'));
  const h = { headers: auth(admin) };

  await test.step('admin: a building, 3 floors and 150 rooms through the paste form', async () => {
    await page.goto(`/${slug}/hk/admin-locations`);
    const add = async (type, parent, names) => {
      await page.getByRole('button', { name: '+ Add Location' }).click();
      await page.locator('#bulkToggle').click();
      await choose(page, 'locType', type);
      if (parent) await choose(page, 'locParent', parent);
      await page.locator('#locNames').fill(names.join('\n'));
      await page.locator('#locForm button[type=submit]').click();
      await expect(page.locator('#modal')).not.toHaveClass(/\bshow\b/); // closes once saved; an error keeps it open
      await toast(page, `${names.length} locations added`);
    };
    await add('Building', null, ['Main Block']);
    await add('Floor', 'Main Block (BUILDING)', ['Floor 1', 'Floor 2', 'Floor 3']);
    for (const f of [1, 2, 3]) await add('Room', `Main Block → Floor ${f} (FLOOR)`, Array.from({ length: 50 }, (_, i) => `Room ${f}${String(i + 1).padStart(2, '0')}`));
    const list = await ok(await request.get('/api/locations', h));
    expect(list.filter((l) => l.type === 'ROOM')).toHaveLength(150);
  });

  await test.step('admin: a cleaning schedule for Room 101', async () => {
    await page.locator('.room-card[data-name="Room 101"] [data-action="schedule"]').click();
    await expect(page.locator('#schedLocName')).toHaveText('Room 101');
    await page.locator('#sGeneral').check();
    await page.locator('#schedForm button[type=submit]').click();
    await toast(page, 'Schedule saved');
  });

  await test.step('admin: a work shift for attendance', async () => {
    await page.goto(`/${slug}/hk/admin-work-shifts`);
    await page.getByRole('button', { name: '+ Add Shift' }).click();
    await page.locator('#sName').fill('Day shift');
    await page.locator('#sStart').fill('00:00');
    await page.locator('#sEnd').fill('23:59');
    await page.locator('#sDefault').check();
    await page.locator('#shiftSaveBtn').click();
    await expect(page.locator('body')).toContainText('Day shift');
  });

  await test.step('admin: 40 workers through the paste form', async () => {
    await page.goto(`/${slug}/hk/admin-workers`);
    await page.getByRole('button', { name: '+ Add Worker' }).click();
    await page.locator('#bulkToggle').click();
    await page.locator('#wList').fill(Array.from({ length: 40 }, (_, i) => `Worker ${i + 1} ${run}, EMP-${i + 1}`).join('\n'));
    await page.locator('#saveBtn').click();
    await toast(page, '40 workers added');
  });

  await test.step('admin: a supervisor', async () => {
    await page.goto(`/${slug}/hk/admin-supervisors`);
    await page.getByRole('button', { name: '+ Add Supervisor' }).click();
    await page.locator('#sName').fill(`Supervisor ${run}`);
    await page.locator('#sEmail').fill(supEmail);
    await page.locator('#sPassword').fill(PASSWORD);
    await page.locator('#saveBtn').click();
    await toast(page, 'Supervisor created');
  });

  await test.step('admin: the checklist shows what is done; floor posters are next', async () => {
    await page.goto(`/${slug}/hk/admin-dashboard`);
    await expect(steps()).toHaveCount(7); // floor check-in is on for a new hospital
    await expect(page.locator('.onb-done')).toHaveCount(5);
    await expect(page.locator('#onboardingList')).toContainText('1 of 150 rooms');
    await expect(page.locator('.onb-next')).toContainText('Print floor posters');
    await page.locator('.onb-next').click();
    await expect(page).toHaveURL(/admin-qr-print/);
    await expect(page.locator('#attendanceTitle')).toHaveValue('Supervisor floor check-in');
  });

  await test.step('supervisor, on a phone: own attendance, floor check-in, then the first cleaning', async () => {
    const list = await ok(await request.get('/api/locations', h)); // the codes printed on the posters
    const floor1 = list.find((l) => l.name === 'Floor 1');
    const room101 = list.find((l) => l.name === 'Room 101');
    const phone = await browser.newContext({ ...devices['Pixel 7'], baseURL, permissions: ['camera'], timezoneId: 'Asia/Kolkata', locale: 'en-IN', extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.46' } });
    const sup = await phone.newPage();
    sup.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });
    await sup.goto(`/${slug}/hk/supervisor-login`);
    await sup.locator('#email').fill(supEmail);
    await sup.locator('#password').fill(PASSWORD);
    await sup.getByRole('button', { name: 'Sign In' }).click();
    await expect(sup).toHaveURL(/supervisor-scan/);

    // What the in-app scanner hands over when it reads the printed Floor 1 poster.
    await sup.evaluate((url) => window.lookupCode(url), `https://app.example.invalid/a/${floor1.qrCode}`);
    const box = sup.locator('#checkInSection');
    await expect(box).toContainText('Mark your own attendance above first.');
    await sup.getByRole('button', { name: 'Take Selfie & Mark Present' }).click();
    await sup.waitForFunction(() => document.getElementById('selfieVideo').videoWidth > 0);
    await sup.locator('#selfieCaptureBtn').click();
    await toast(sup, 'Marked Present');
    await box.getByRole('button', { name: 'Check in on this floor' }).click();
    await expect(box).toContainText('✓ Checked in on Main Block → Floor 1 until');

    // Room 101's QR code, read by the in-app scanner, then its cleaning form.
    await sup.evaluate((code) => window.lookupCode(code), room101.qrCode);
    await expect(sup.locator('#locationCard h3')).toHaveText('Room 101');
    await sup.locator('#locationCard').getByRole('link', { name: 'Cleaning Record' }).click();
    await expect(sup.locator('#locName')).toHaveText('Room 101');
    await pickRound(sup, 'General');
    const p = await photo('Room 101');
    const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
    await sup.locator('#photoInput').setInputFiles([f]);
    await expect(sup.locator('#photoCount')).toHaveText('1', { timeout: 60_000 });
    await sup.locator('#workerList label', { hasText: `Worker 1 ${run}` }).first().locator('input').check();
    await sup.locator('#submitBtn').click({ position: { x: 15, y: 10 } }); // the waiting note covers the middle (U6)
    await sup.locator('#_cfmYes').click();
    await expect(sup.locator('#successView .success-title')).toHaveText('Cleaning Saved!');
    await expect(sup.locator('#outboxBadge')).toHaveCount(0, { timeout: 60_000 }); // sent from the phone
    const body = await ok(await request.get(`/api/cleaning-records?locationId=${room101.id}&limit=50`, h));
    expect((body.records || body.data || body).length).toBe(1);
    await phone.close();
  });

  await test.step('admin: every step done, the checklist is gone', async () => {
    await page.goto(`/${slug}/hk/admin-dashboard`);
    await expect(page.locator('#kpiGrid')).toContainText('Cleaned Today');
    await expect(page.locator('#onboardingCard')).toBeHidden();
  });

  expect(pageErrors).toEqual([]);
});

'use strict';

// The dev server's demo data (apps/api/scripts/seed-demo.js), run against this
// test app: it refuses production, builds both demo hospitals with history and
// working logins, and a second run adds nothing.
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect } = require('@playwright/test');
const { PASSWORD, auth, ok } = require('./helpers');
const config = require('../playwright.config');

const appEnv = config.webServer.find((s) => s.command === 'node index.js').env;
const script = path.join(__dirname, '..', '..', 'apps', 'api', 'scripts', 'seed-demo.js');
const seed = (extra = {}) => execFileSync(process.execPath, [script], {
  env: { ...process.env, ...appEnv, DEMO_PASSWORD: PASSWORD, DEMO_DAYS: '3', ...extra },
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.3' } });

test('demo hospitals for the dev server', async ({ page, request }) => {
  test.setTimeout(180_000); // four hospitals, built and checked again several times: over a minute on CI
  // The script expects the server owner to exist already, as on dev.
  const boot = await request.post('/api/auth/bootstrap', { data: { adminKey: appEnv.ADMIN_KEY, name: 'E2E Owner', email: 'owner@example.invalid', password: PASSWORD } });
  if (boot.status() !== 409) await ok(boot);
  const adminLogin = (email) => request.post('/api/auth/login', { data: { email, password: PASSWORD } });

  await test.step('refuses to run for any other server', async () => {
    expect(() => seed({ APP_URL: 'https://app.kodspot.in' })).toThrow(/refusing to run/);
    expect((await adminLogin('admin.city@example.com')).ok()).toBe(false);
  });

  let admin;
  let cleaned;
  await test.step('first run builds both hospitals with history', async () => {
    const out = seed();
    expect(out).toContain('Demo City Hospital: created');
    expect(out).toContain('Demo Care Clinic: created');
    expect(out).toContain('Demo Night Hospital: created');

    admin = (await ok(await adminLogin('admin.city@example.com'))).token;
    cleaned = (await ok(await request.get('/api/cleaning-records', { headers: auth(admin) }))).total;
    expect(cleaned).toBeGreaterThan(0);

    // Attendance on the most recent past working day (Sunday is the weekly off).
    let day = 1;
    while (new Date(Date.now() + 5.5 * 3600e3 - day * 86400e3).getUTCDay() === 0) day++;
    const date = new Date(Date.now() + 5.5 * 3600e3 - day * 86400e3).toISOString().slice(0, 10);
    const att = await ok(await request.get(`/api/attendance?date=${date}`, { headers: auth(admin) }));
    const rows = Array.isArray(att) ? att : att.records;
    expect(rows.filter((r) => r.status === 'PRESENT').length).toBeGreaterThan(0);

    const tickets = JSON.stringify(await ok(await request.get('/api/tickets', { headers: auth(admin) })));
    expect(tickets).toContain('Broken glass in the corridor');

    await ok(await adminLogin('supervisor1.care@example.com'));
  });

  await test.step('the demo admin signs in on the admin page', async () => {
    await page.goto('/demo-city-hospital/hk/admin-login');
    await page.locator('#email').fill('admin.city@example.com');
    await page.locator('#password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/admin-dashboard/);
    await expect(page.getByText('Demo City Hospital').first()).toBeVisible();
  });

  await test.step('a second run adds nothing', async () => {
    const out = seed();
    expect(out).toContain('Demo City Hospital: already there; 0 cleaning records');
    expect(out).toContain('Demo Care Clinic: already there; 0 cleaning records');
    expect(out).toContain('Demo Night Hospital: already there; 0 cleaning records');
    expect((await ok(await request.get('/api/cleaning-records', { headers: auth(admin) }))).total).toBe(cleaned);
  });

  await test.step('a new DEMO_PASSWORD becomes the password of the existing demo logins', async () => {
    const NEW = PASSWORD + '-new';
    const out = seed({ DEMO_PASSWORD: NEW });
    expect(out).toContain('admin.night@example.com: password set to DEMO_PASSWORD');
    expect(out).toContain('supervisor1.night@example.com: password set to DEMO_PASSWORD');
    expect(out).not.toContain(NEW); // the password itself is never printed
    for (const email of ['admin.night@example.com', 'supervisor1.night@example.com']) {
      const res = await ok(await request.post('/api/auth/login', { data: { email, password: NEW } }));
      expect(res.user.mustChangePassword).toBe(false); // no password-change screen
      expect((await adminLogin(email)).ok()).toBe(false); // the old one no longer works
    }
    // The hospitals' data is untouched.
    const cityAdmin = (await ok(await request.post('/api/auth/login', { data: { email: 'admin.city@example.com', password: NEW } }))).token;
    expect((await ok(await request.get('/api/cleaning-records', { headers: auth(cityAdmin) }))).total).toBe(cleaned);

    // Back to the usual password; a run with nothing to change says nothing about passwords.
    expect(seed()).toContain('admin.night@example.com: password set to DEMO_PASSWORD');
    expect(seed()).not.toContain('password set');
  });

  await test.step('a demo login the owner reset to the same password needs no change screen after the next run', async () => {
    const email = 'supervisor1.night@example.com';
    const id = (await ok(await adminLogin(email))).user.id;
    const owner = (await ok(await request.post('/api/auth/login', { data: { adminKey: appEnv.ADMIN_KEY } }))).token;
    await ok(await request.patch(`/api/superadmin/users/${id}/password`, { headers: auth(owner), data: { password: PASSWORD } }));
    expect((await ok(await adminLogin(email))).user.mustChangePassword).toBe(true);

    expect(seed()).toContain(`${email}: password set to DEMO_PASSWORD`);
    expect((await ok(await adminLogin(email))).user.mustChangePassword).toBe(false);
  });
});

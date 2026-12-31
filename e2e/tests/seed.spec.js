'use strict';

// Starting point for the Playwright test agents (planner, generator, healer):
// a fresh hospital with rooms, workers and a supervisor, the admin and the
// supervisor both signed in in this browser, and the admin dashboard open.
// Also runs with the other tests as a quick check that both logins work.
const { test, expect } = require('@playwright/test');
const { setupHospital } = require('./helpers');

// A fresh address each run: the agents re-run this file often, and the app allows 10 logins per 15 minutes per address.
const rnd = () => Math.floor(Math.random() * 250) + 1;
test.use({ extraHTTPHeaders: { 'X-Forwarded-For': `10.98.${rnd()}.${rnd()}` } });

test('seed', async ({ page, request }) => {
  const s = await setupHospital(request);
  const org = `/${s.org.slug}/hk`;
  console.log([
    `Hospital: ${s.org.name}   (pages under ${org}/...)`,
    `Admin: ${s.adminEmail}   Supervisor: ${s.supEmail}   Password (both): ${s.password}`,
    `Rooms and QR codes: ${s.rooms.map((r) => `${r.name}=${r.qrCode}`).join(', ')}  (scan link: /s/<code>)`,
    `Workers: ${s.workers.map((w) => w.name).join(', ')}   Attendance mode: semi`,
    `Supervisor pages: ${org}/supervisor-scan, supervisor-attendance, supervisor-tickets, supervisor-my-day`,
  ].join('\n'));

  await page.goto(`${org}/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);

  await page.goto(`${org}/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
  await expect(page.getByText(s.org.name).first()).toBeVisible();
});

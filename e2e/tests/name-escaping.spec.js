'use strict';

// Bug S1: names typed by a hospital admin end up inside onclick="…" handlers. A name with
// a double quote broke out of the handler (injecting HTML attributes), and a name with a
// backslash broke out of the JavaScript string (running code on click). Whoever opened the
// list ran it, including the super admin. Apostrophes (D'Souza) must keep working.
const { test, expect } = require('@playwright/test');
const { auth, ok, setupHospital } = require('./helpers');

const ATTR_INJECTION = 'Asha" data-pwned="1';          // breaks out of onclick="…"
const JS_INJECTION = "Ravi\\');window.__pwned=1;//";      // breaks out of '…' inside onclick
const APOSTROPHE = "Meena D'Souza";                       // must still work

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.4' } });

test('names with quotes or backslashes cannot run code in admin or super admin screens', async ({ page, request }) => {
  const s = await setupHospital(request);
  const h = { headers: auth(s.admin) };
  const run = s.run;
  const names = [ATTR_INJECTION, JS_INJECTION, APOSTROPHE].map((n) => `${n} ${run}`);
  const workers = [];
  for (const name of names) workers.push(await ok(await request.post('/api/workers', { ...h, data: { name } })));
  await ok(await request.post('/api/supervisors', { ...h, data: { name: `${ATTR_INJECTION} ${run}`, email: `pwn-${run}@example.invalid`, password: s.password } }));

  const pwned = () => page.evaluate(() => ({ attr: document.querySelectorAll('[data-pwned]').length, js: window.__pwned === 1 }));

  await test.step('hospital admin: worker list and its buttons', async () => {
    await page.goto(`/${s.org.slug}/hk/admin-login`);
    await page.locator('#email').fill(s.adminEmail);
    await page.locator('#password').fill(s.password);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(/admin-dashboard/);
    await page.goto(`/${s.org.slug}/hk/admin-workers`);
    for (const name of names) await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
    expect(await pwned()).toEqual({ attr: 0, js: false });

    // Clicking Stats passes the name through the handler: no code runs, and the name shows exactly.
    for (const [i, w] of workers.entries()) {
      await page.locator(`button[onclick^="showStats('${w.id}'"]`).click();
      await expect(page.locator('#statsTitle')).toHaveText(`${names[i]} — Analytics`);
      await page.keyboard.press('Escape');
      await page.evaluate(() => document.querySelectorAll('.modal-overlay.open, .modal.open').forEach((m) => m.classList.remove('open')));
    }
    expect(await pwned()).toEqual({ attr: 0, js: false });
  });

  await test.step('super admin: workers and supervisors tabs', async () => {
    await page.evaluate(() => localStorage.clear());
    await page.goto('/superadmin-login');
    await page.locator('#adminKey').fill(process.env.E2E_ADMIN_KEY);
    await page.locator('#saBtn').click();
    await expect(page).toHaveURL(/superadmin-dashboard/);
    for (const tab of ['workers', 'supervisors']) {
      await page.locator(`.sa-tab[data-tab="${tab}"]`).click();
      await page.waitForLoadState('networkidle');
    }
    await expect(page.getByText(`${ATTR_INJECTION} ${run}`, { exact: true }).first()).toBeAttached();
    expect(await pwned()).toEqual({ attr: 0, js: false });
  });
});

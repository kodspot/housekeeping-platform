'use strict';

// Owner review 29 Dec 2026, issues 1-3 (BUGS.md Q1, Q3): the super admin, a hospital admin and a
// supervisor signed in on one browser replaced each other. The owner's own steps: sign in as admin
// in one tab and as super admin in another, hard refresh both, enter the hospital, sign out of one.
// Every tab must stay on its own account, and one sign-out must not end the others.
const { test, expect } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.61' } });

const me = (page) => page.evaluate(async () => { const r = await App.apiFetchJson('/auth/me'); return r && { role: r.role, name: r.name, org: r.org && r.org.name }; });
const menuName = (page) => page.locator('.user-menu-name, .user-menu-trigger').first();

test('admin, super admin and supervisor in one browser: each tab keeps its own account', async ({ context, request }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);
  const slug = s.org.slug;
  const ownerName = (await ok(await request.get('/api/auth/me', { headers: auth(s.owner) }))).name;

  // Tab 1: the hospital admin.
  const adminTab = await context.newPage();
  await adminTab.goto(`/${slug}/hk/admin-login`);
  await adminTab.locator('#email').fill(s.adminEmail);
  await adminTab.locator('#password').fill(PASSWORD);
  await adminTab.getByRole('button', { name: 'Sign In' }).click();
  await expect(adminTab).toHaveURL(/admin-dashboard/);

  // Tab 2: the super admin signs in. Tab 1, also after a hard refresh, is still the admin.
  const ownerTab = await context.newPage();
  await ownerTab.goto('/superadmin-login');
  await ownerTab.locator('#adminKey').fill(process.env.E2E_ADMIN_KEY);
  await ownerTab.locator('#saBtn').click();
  await expect(ownerTab).toHaveURL(/superadmin-dashboard/);
  await adminTab.reload();
  await expect(adminTab).toHaveURL(/admin-dashboard/);
  expect(await me(adminTab)).toEqual({ role: 'ADMIN', name: 'E2E Admin', org: s.org.name });
  await expect(adminTab.locator('#sa-banner')).toBeHidden();
  await expect(menuName(adminTab)).toContainText('E2E Admin');

  // Tab 2 after a hard refresh is still the super admin (it used to be signed out).
  await ownerTab.reload();
  await expect(ownerTab).toHaveURL(/superadmin-dashboard/);
  expect((await me(ownerTab)).role).toBe('SUPER_ADMIN');
  await expect(menuName(ownerTab)).toContainText(ownerName);

  // Tab 3: a supervisor of the same hospital, as on a shared office computer.
  const supTab = await context.newPage();
  await supTab.goto(`/${slug}/hk/supervisor-login`);
  await supTab.locator('#email').fill(s.supEmail);
  await supTab.locator('#password').fill(PASSWORD);
  await supTab.getByRole('button', { name: 'Sign In' }).click();
  await expect(supTab).toHaveURL(/supervisor-scan/);

  // "Enter hospital" still works, and marks only the tab it was clicked in.
  await ownerTab.locator(`button[onclick^="enterOrg('${s.org.id}'"]`).click();
  await expect(ownerTab).toHaveURL(new RegExp(`/${slug}/(hk/)?admin-dashboard`));
  await expect(ownerTab.locator('#sa-banner')).toContainText('Viewing as Super Admin');
  await expect(ownerTab.locator('#sa-banner')).toContainText(s.org.name);
  expect(await me(ownerTab)).toEqual({ role: 'SUPER_ADMIN', name: ownerName, org: s.org.name });
  await ownerTab.reload();
  await expect(ownerTab.locator('#sa-banner')).toContainText('Viewing as Super Admin');
  await adminTab.reload();
  expect((await me(adminTab)).role).toBe('ADMIN');
  await expect(adminTab.locator('#sa-banner')).toBeHidden();
  // A second super admin tab is outside the hospital; the entered tab stays inside.
  const ownerTab2 = await context.newPage();
  await ownerTab2.goto('/superadmin-dashboard');
  await expect(ownerTab2).toHaveURL(/superadmin-dashboard/);
  await ownerTab.reload();
  await expect(ownerTab.locator('#sa-banner')).toContainText(s.org.name);
  // The audit log names who really saved: a change made in the admin's tab is the admin's.
  await adminTab.evaluate(() => App.apiFetch('/workers', { method: 'POST', body: JSON.stringify({ name: 'Added in the admin tab' }) }));
  const logs = await ok(await request.get('/api/audit-logs?limit=20', { headers: auth(s.admin) }));
  const added = (logs.logs || logs).find((l) => /worker/i.test(l.action + l.entityType) && JSON.stringify(l).includes('Added in the admin tab'));
  expect(added, 'audit line for the new worker').toBeTruthy();
  expect(JSON.stringify(added)).toContain('E2E Admin');

  // The super admin signs out (from inside the hospital). Its sign-in ends on the server too;
  // the admin and the supervisor are still signed in.
  const ownerSignIn = await ownerTab.evaluate(() => localStorage.getItem('sa_token'));
  expect(ownerSignIn).toBeTruthy();
  await ownerTab.evaluate(() => App.logout());
  await expect(ownerTab).toHaveURL(/superadmin-login/);
  await expect.poll(async () => (await request.get('/api/superadmin/analytics', { headers: auth(ownerSignIn) })).status()).toBe(401);
  await expect(ownerTab2, 'the other super admin tab goes to its sign-in page').toHaveURL(/superadmin-login/);
  await adminTab.reload();
  await expect(adminTab).toHaveURL(/admin-dashboard/);
  expect((await me(adminTab)).role).toBe('ADMIN');
  await supTab.reload();
  await expect(supTab).toHaveURL(/supervisor-scan/);

  // The admin signs out: the supervisor stays signed in, with the hospital's name still shown.
  await adminTab.evaluate(() => App.logout());
  await expect(adminTab).toHaveURL(/admin-login/);
  await supTab.reload();
  await expect(supTab).toHaveURL(/supervisor-scan/);
  expect(await supTab.evaluate(async () => (await App.supFetchJson('/auth/me')).role)).toBe('SUPERVISOR');
});

test('a tab opened as one admin stops when another admin signs in on the same browser', async ({ context, request }) => {
  test.setTimeout(120_000);
  const a = await setupHospital(request);
  const b = await setupHospital(request);
  const tabA = await context.newPage();
  await tabA.goto(`/${a.org.slug}/hk/admin-login`);
  await tabA.locator('#email').fill(a.adminEmail);
  await tabA.locator('#password').fill(PASSWORD);
  await tabA.getByRole('button', { name: 'Sign In' }).click();
  await expect(tabA).toHaveURL(/admin-dashboard/);
  await tabA.goto(`/${a.org.slug}/hk/admin-workers`);
  await expect(tabA.locator('#topbar-nav a').first()).toBeVisible();

  // Another tab: hospital B's admin signs in (what the sign-in page stores).
  const loginB = await ok(await request.post('/api/auth/login', { data: { email: b.adminEmail, password: PASSWORD } }));
  const tabB = await context.newPage();
  await tabB.goto('/privacy');
  await tabB.evaluate(({ token, user }) => { localStorage.setItem('token', token); localStorage.setItem('user', JSON.stringify(user)); }, loginB);

  await expect(tabA.getByText('This page has stopped')).toBeVisible();
  const sent = [];
  tabA.on('request', (r) => { if (r.url().includes('/api/')) sent.push(r.url()); });
  expect(await tabA.evaluate(() => App.apiFetch('/workers', { method: 'POST', body: JSON.stringify({ name: 'Typed for hospital A' }) }))).toBeNull();
  expect(sent, 'nothing left the stopped page').toEqual([]);
  const workersB = await ok(await request.get('/api/workers?limit=100', { headers: auth(b.admin) }));
  expect(JSON.stringify(workersB)).not.toContain('Typed for hospital A');
  // "Continue" goes to the new account's own hospital, never hospital A's address.
  await tabA.getByRole('link', { name: /Continue as/ }).click();
  await expect(tabA).toHaveURL(new RegExp(`/${b.org.slug}/hk/admin-dashboard`));
  await expect(tabA.locator('.topbar-brand')).toContainText(b.org.name);
});

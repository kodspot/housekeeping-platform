'use strict';

// Weekly offs, set by the hospital's own admin (owner 2026-12-30): from Settings to the Weekly
// offs page; the hospital's days from next month and one person's own rule from this month.
// Each change shows what it means first and asks for the password once.
const { test, expect } = require('@playwright/test');
const { setupHospital, auth, ok } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.41' } });

test('an admin changes the hospital\'s weekly off days and gives one person rotating offs', async ({ page, request }) => {
  const s = await setupHospital(request);
  // New hospitals start with offs on any day (owner 31 Dec 2026); this hospital has chosen fixed days.
  const h = auth(s.admin);
  const { confirmToken } = await ok(await request.post('/api/settings/confirm-password', { headers: h, data: { password: s.password } }));
  await ok(await request.put('/api/settings/attendance.offCounting', { headers: { ...h, 'x-confirm-token': confirmToken }, data: { value: 'FIXED' } }));
  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);

  await page.goto(`/${s.org.slug}/hk/admin-settings`);
  await page.getByRole('link', { name: 'Set weekly offs →' }).click();
  await expect(page).toHaveURL(/admin-weekly-offs/);
  await expect(page.locator('#hNow')).toHaveText('Now: Sunday off for everyone.');
  await expect(page.locator('#pOwn')).toHaveText('Nobody: everyone follows the hospital\'s rule.');

  // The hospital: Friday and Saturday off, from next month.
  await page.locator('#hDays input[value="0"]').uncheck();
  await page.locator('#hDays input[value="5"]').check();
  await page.locator('#hDays input[value="6"]').check();
  await expect(page.locator('input[name=hFrom][value=next]')).toBeChecked();
  await page.locator('#hSave').click();
  const change = page.locator('#woChange');
  await expect(change).toContainText('For the hospital: Friday and Saturday off for everyone');
  await expect(change).toContainText('Nobody has attendance in that month yet');
  await page.locator('#woPassword').fill(s.password);
  await page.locator('#woSave').click();
  await expect(page.locator('.toast', { hasText: 'Weekly offs saved' }).last()).toBeVisible();
  await expect(page.locator('#hNow')).toHaveText('Now: Sunday off for everyone.');
  await expect(page.locator('#hWait')).toContainText('Friday and Saturday off for everyone');

  // One person: offs on any day, from this month. The password is not asked again.
  const person = s.workers[0];
  await page.locator('#pOpen').click();
  await page.locator('#pSearch').fill(person.name.slice(0, 5));
  await page.locator('#pList label', { hasText: person.name }).locator('input').check();
  await page.locator('input[name=pMode][value=FLEXIBLE]').check();
  await page.locator('input[name=pFrom][value=this]').check();
  await page.locator('#pSave').click();
  await expect(change).toContainText('1 person: offs on any day: as many in a month as it has Sundays');
  await expect(page.locator('#woPwWrap')).toBeHidden();
  await page.locator('#woSave').click();
  await expect(page.locator('#pOwn')).toContainText(person.name);
  await expect(page.locator('#pOwn')).toContainText('offs on any day: as many in a month as it has Sundays');
  await expect(page.locator('#woHist')).toContainText('Hospital\'s off days: Sunday → Friday and Saturday');
  // The form is ready for the next change: nobody is still ticked.
  await page.locator('#pOpen').click();
  await expect(page.locator('#pList input:checked')).toHaveCount(0);
  await expect(page.locator('#woHist')).toContainText(person.name + ': the hospital\'s rule → offs on any day');

  // The server holds what the page shows.
  const saved = await ok(await request.get('/api/settings/weekly-offs', { headers: auth(s.admin) }));
  expect(saved.hospital).toMatchObject({ mode: 'FIXED', days: [0], next: { mode: 'FIXED', days: [5, 6] } });
  expect(saved.people.find((p) => p.id === person.id).own).toEqual({ mode: 'FLEXIBLE', days: [0] });
  expect(pageErrors).toEqual([]);
});

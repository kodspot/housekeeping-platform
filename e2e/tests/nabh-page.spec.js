'use strict';

// The NABH page (owner, 31 Dec 2026): the result is for the rooms in use; a hospital that did not
// record its empty rooms sees what is known and why there is no percentage, never a guess.
const { test, expect } = require('@playwright/test');
const { setupHospital, auth, ok } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.78' } });

test('NABH page: without recorded empty rooms, and with them', async ({ page, request }) => {
  const s = await setupHospital(request);
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { nabhEnabled: true } }));
  for (const r of s.rooms) await ok(await request.put(`/api/locations/${r.id}/schedule`, { headers: auth(s.admin), data: { frequency: 'TWICE_DAILY', shifts: ['MORNING', 'AFTERNOON'] } }));
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);

  await page.goto(`/${s.org.slug}/hk/admin-nabh`);
  await expect(page.locator('#scoreLbl')).toHaveText('Cleaning rounds done');
  await expect(page.locator('#scoreVal')).toHaveText('0');
  await expect(page.locator('#scoreTier')).toContainText('empty rooms were not recorded');
  await expect(page.locator('#scoreNoEmpty')).toHaveText('');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/nabh-not-recorded.png`, fullPage: true });

  // The same answer as a hospital that records its empty rooms gets it.
  await page.route('**/api/nabh/preview*', async (route) => {
    const res = await route.fetch();
    const data = await res.json();
    const use = { required: 1840, done: 1801, vacant: 960, rate: 97.9 };
    data.summary.inUse = { recorded: true, from: data.period.from, to: data.period.to, days: data.period.days - 1, ...use };
    for (const t of [...data.shifts, ...data.types, ...data.floors]) t.inUse = use;
    await route.fulfill({ response: res, json: data });
  });
  await page.reload();
  await expect(page.locator('#scoreVal')).toHaveText('97.9%');
  await expect(page.locator('#scoreLbl')).toHaveText('Rounds done in rooms and areas in use');
  await expect(page.locator('#scoreNoEmpty')).toContainText('1,801 of 1,840 rounds; 960 in rooms recorded empty left out. Counted on 29 days');
  await expect(page.locator('#floorsBody')).toContainText('97.9%');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/nabh-recorded.png`, fullPage: true });
  expect(errors).toEqual([]);
});

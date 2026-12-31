'use strict';

// The cleaning schedule of a room, on the real page (owner's screenshots, 31 Dec 2026): a room said
// "Once Daily" with two rounds ticked. The ticked rounds decide; the form now asks only "every day or
// once a week", the stored word follows the ticks, and a room without a schedule does not show the
// choice of the room opened before it.
const { test, expect } = require('@playwright/test');
const { setupHospital, auth, ok } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.77' } });

test('the schedule form follows the ticked rounds', async ({ page, request }) => {
  const s = await setupHospital(request);
  const h = { headers: auth(s.admin) };
  const [r1, r2] = s.rooms;
  await ok(await request.put(`/api/locations/${r1.id}/schedule`, { ...h, data: { frequency: 'WEEKLY', shifts: ['GENERAL'] } }));
  const fresh = await ok(await request.post('/api/locations', { ...h, data: { name: 'Ward 198', type: 'ROOM', parentId: r1.parentId || s.floors[0].id } }));
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
  await page.goto(`/${s.org.slug}/hk/admin-locations`);
  await page.waitForFunction(() => typeof openScheduleModal === 'function');
  const open = (l) => page.evaluate(([id, name]) => openScheduleModal(id, name), [l.id, l.name]);
  const schedule = async (l) => { const r = await request.get(`/api/locations/${l.id}/schedule`, h); return r.status() === 404 ? { shifts: [] } : ok(r); }; // 404 until it is saved

  await open(r1);
  await expect(page.locator('#sGeneral')).toBeChecked();
  await expect(page.locator('#schedFreq')).toHaveValue('WEEKLY');
  await page.locator('#scheduleModal').getByRole('button', { name: 'Cancel' }).click();

  await open(fresh.location || fresh); // no schedule yet
  await expect(page.locator('#schedFreq')).toHaveValue('DAILY');
  await expect(page.locator('#scheduleModal .cs-trigger')).toContainText('Every day');
  await page.locator('#sMorning').check();
  await page.locator('#sAfternoon').check();
  await page.locator('#schedForm button[type=submit]').click();
  await expect.poll(async () => { const x = await schedule(fresh.location || fresh); return [x.frequency, x.shifts.length]; }).toEqual(['TWICE_DAILY', 2]);
  await expect(page.locator('#scheduleModal')).toBeHidden(); // the save closes the form after the server has it

  // The hospital's case: "Once Daily" stored beside two rounds. Opening and saving puts it right.
  await ok(await request.put(`/api/locations/${r2.id}/schedule`, { ...h, data: { frequency: 'ONCE_DAILY', shifts: ['MORNING', 'AFTERNOON'] } }));
  await open(r2);
  await expect(page.locator('#sAfternoon')).toBeChecked();
  await page.locator('#schedForm button[type=submit]').click();
  await expect.poll(async () => (await schedule(r2)).frequency).toBe('TWICE_DAILY');
});

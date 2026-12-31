'use strict';

// Vacant rooms, the whole way through (owner rules 2026-12-23): a supervisor's mark shows on
// the admin's dashboard and on the Vacant rooms page with its photo; the admin rejects it
// with a reason and the numbers go back; nothing is deleted.
const { test, expect } = require('@playwright/test');
const { setupHospital, auth, ok, form, photo, minutesIST } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.32' } });

test('supervisor marks a room empty; the admin sees it everywhere, then rejects it', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { vacantRooms: true });
  const [ward101, ward102] = s.rooms;
  for (const r of [ward101, ward102]) {
    await ok(await request.put(`/api/locations/${r.id}/schedule`, { headers: auth(s.admin), data: { frequency: 'ONCE_DAILY', shifts: ['GENERAL'] } }));
  }
  // Marked empty late yesterday evening (a mark that waited on the phone): empty when today's round started.
  const sup = (await ok(await request.post('/api/auth/login', { data: { email: s.supEmail, password: s.password } }))).token;
  const agoMs = String((minutesIST() + 5) * 60000);
  const marked = await request.post('/api/room-vacancies', { headers: auth(sup), multipart: form({ locationId: ward101.id, agoMs }, [await photo('empty-room')]) });
  expect(marked.status(), await marked.text()).toBe(201);

  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);

  // Dashboard: one room required (Ward 102), one vacant; the vacant room has its own colour.
  const kpi = page.locator('.kpi-card.kpi-rooms');
  await expect(kpi.locator('.kpi-value')).toHaveText('0%');
  await expect(kpi.locator('.kpi-sub')).toContainText('0 cleaned of 1 required · 1 vacant');
  await expect(page.locator('.rs-card', { hasText: 'Ward 101' })).toHaveClass(/rs-vacant/);
  await expect(page.locator('.rs-card', { hasText: 'Ward 102' })).not.toHaveClass(/rs-vacant/);
  await expect(page.locator('#statusSummary')).toContainText('1 Vacant');
  await expect(page.locator('#shiftProgress')).toContainText('0 / 1 rooms · 1 vacant');

  // The Vacant rooms page, from the dashboard link.
  await kpi.getByRole('link', { name: '1 room vacant now' }).click();
  await expect(page).toHaveURL(/admin-vacant-rooms/);
  await expect(page.locator('#vrOpenTitle')).toHaveText('Vacant now (1)');
  const row = page.locator('#vrOpen tbody tr');
  await expect(row).toContainText('Main Building → Floor 1 → Ward 101');
  await expect(row).toContainText(s.supName);
  await expect(row.locator('td').nth(4)).toHaveText('No'); // cleaned since vacated
  await expect.poll(() => row.locator('img').evaluate((img) => img.complete && img.naturalWidth > 0), { message: 'the photo of the empty room loads' }).toBe(true);

  // Reject needs a reason.
  await row.getByRole('button', { name: 'Reject' }).click();
  await page.locator('#_prmInput').fill('no');
  await page.locator('#_prmYes').click();
  await expect(page.locator('.toast', { hasText: 'Give a reason' }).last()).toBeVisible();
  await expect(page.locator('#vrOpenTitle')).toHaveText('Vacant now (1)');
  await row.getByRole('button', { name: 'Reject' }).click();
  await page.locator('#_prmInput').fill('Patient was in the room all day');
  await page.locator('#_prmYes').click();
  await expect(page.locator('.toast', { hasText: 'Vacancy rejected' }).last()).toBeVisible();
  await expect(page.locator('#vrOpenTitle')).toHaveText('Vacant now (0)');
  const hist = page.locator('#vrAll tbody tr');
  await expect(hist).toHaveCount(1);
  await expect(hist).toContainText('Rejected');
  await expect(hist).toContainText('E2E Admin: Patient was in the room all day');

  // The history as a spreadsheet file.
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download CSV' }).click()]);
  const csv = require('node:fs').readFileSync(await download.path(), 'utf8');
  expect(csv).toContain('"Room","Vacant from"');
  expect(csv).toContain('Ward 101');
  expect(csv).toContain('"Rejected","E2E Admin","Patient was in the room all day"');

  // Rejected: both rooms are required again and Ward 101 is no longer shown as vacant.
  await page.goto(`/${s.org.slug}/hk/admin-dashboard`);
  await expect(page.locator('.rs-card', { hasText: 'Ward 101' })).toBeVisible();
  await expect(page.locator('.rs-card', { hasText: 'Ward 101' })).not.toHaveClass(/rs-vacant/);
  await expect(page.locator('.kpi-card.kpi-rooms .kpi-sub')).not.toContainText('vacant');
  await expect(page.locator('#shiftProgress')).toContainText('0 / 2 rooms');

  // The rejection can be undone; the vacancy then counts for the time it ran. Nothing was deleted.
  await page.goto(`/${s.org.slug}/hk/admin-vacant-rooms`);
  await page.locator('#vrAll').getByRole('button', { name: 'Undo rejection' }).click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('.toast', { hasText: 'Rejection undone' }).last()).toBeVisible();
  await expect(page.locator('#vrAll tbody tr')).toContainText('Ended');
  const { vacancies } = await ok(await request.get('/api/room-vacancies?state=all', { headers: auth(s.admin) }));
  expect(vacancies.map((v) => v.status)).toEqual(['ENDED']);

  // Settings links to the page.
  await page.goto(`/${s.org.slug}/hk/admin-settings`);
  await expect(page.getByRole('link', { name: /See vacant rooms/ })).toHaveAttribute('href', `/${s.org.slug}/hk/admin-vacant-rooms`);
  await expect(page.locator('.st-row', { hasText: 'Vacant rooms' }).first().locator('select')).toHaveValue('true');
  expect(pageErrors).toEqual([]);
});

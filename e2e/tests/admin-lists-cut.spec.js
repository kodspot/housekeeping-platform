'use strict';

// Review admin-reports-5 (BUGS.md H18): the vacant-room history and the floor check-in list stop
// at 500 rows and the API says so (truncated: true), but the pages did not, and the vacancy CSV
// built from the screen looked complete. More than 500 rows are slow to make here, so the test
// takes the real answer and marks it cut, as the API does past 500 rows.
const fs = require('fs');
const { test, expect } = require('@playwright/test');
const { setupHospital, auth, ok, form, photo } = require('./helpers');

test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.41' } });

async function cut(route) {
  const res = await route.fetch();
  await route.fulfill({ response: res, json: { ...(await res.json()), truncated: true } });
}

async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
}

test('a cut vacant-room history says so on the screen and in the CSV', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { vacantRooms: true });
  await ok(await request.put(`/api/locations/${s.rooms[0].id}/schedule`, { headers: auth(s.admin), data: { frequency: 'ONCE_DAILY', shifts: ['GENERAL'] } }));
  const sup = (await ok(await request.post('/api/auth/login', { data: { email: s.supEmail, password: s.password } }))).token;
  const marked = await request.post('/api/room-vacancies', { headers: auth(sup), multipart: form({ locationId: s.rooms[0].id }, [await photo('empty-room')]) });
  expect(marked.status(), await marked.text()).toBe(201);
  await signIn(page, s);
  await page.route(/\/api\/room-vacancies\?state=all/, cut);
  await page.goto(`/${s.org.slug}/hk/admin-vacant-rooms`);
  await expect(page.locator('#vrAll')).toContainText('Showing the newest 500: choose a shorter period');
  await expect(page.locator('#vrOpen')).not.toContainText('Showing the newest 500');

  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#vrCsv').click()]);
  const csv = fs.readFileSync(await download.path(), 'utf8').replace(/^\ufeff/, '');
  expect(csv.split('\r\n')[0]).toBe('"Showing the newest 500: choose a shorter period"');
  expect(csv.split('\r\n')[1]).toMatch(/^"Room","Vacant from"/);
});

test('a cut floor check-in list says so', async ({ page, request }) => {
  const s = await setupHospital(request, undefined, { floorCheckIn: true });
  const sups = (await ok(await request.get('/api/supervisors?limit=200&active=true', { headers: auth(s.admin) }))).supervisors;
  const supervisorId = sups.find((x) => x.name === s.supName).id;
  await ok(await request.post('/api/floor-check-ins/on-behalf', { headers: auth(s.admin), data: { supervisorId, locationId: s.floors[0].id, reason: 'Poster torn on Floor 1' } }));
  await signIn(page, s);
  await page.route(/\/api\/floor-check-ins\?date=/, cut);
  await page.goto(`/${s.org.slug}/hk/admin-floor-check-ins`);
  await expect(page.locator('#fcList')).toContainText('Showing the newest 500');
});

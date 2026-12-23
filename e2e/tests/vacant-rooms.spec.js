'use strict';

// Vacant rooms on the supervisor's phone (owner rules 2026-12-23): a patient room is marked
// empty with one photo; scanning it again asks "Patient is here now" or "Still empty, record
// cleaning"; marks made without network wait on the phone like cleaning records.
const { test, expect, devices } = require('@playwright/test');
const fs = require('node:fs');
const { setupHospital, PASSWORD, auth, ok, cameraPhoto } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.31' } });

// A hospital with a daily schedule on Ward 101 (only scheduled patient rooms can be marked).
async function hospital(request, opts) {
  const s = await setupHospital(request, undefined, opts);
  await ok(await request.put(`/api/locations/${s.rooms[0].id}/schedule`, { headers: auth(s.admin), data: { frequency: 'ONCE_DAILY', shifts: ['GENERAL'] } }));
  return s;
}
async function signIn(page, s) {
  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
}
async function openRoom(page, room) {
  await page.goto(`/s/${room.qrCode}`);
  await expect(page.locator('#locName')).toHaveText(room.name);
}
async function markEmpty(page, testInfo) {
  const p = await cameraPhoto('IMG_empty.jpg');
  const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
  await page.locator('#vacantPhotoInput').setInputFiles([f]);
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#successView')).toContainText('Room Marked Empty', { timeout: 60_000 });
}
const vacancies = async (request, s, q = '?state=all') => (await ok(await request.get('/api/room-vacancies' + q, { headers: auth(s.admin) }))).vacancies;

test('mark a room empty with one photo; scan again: still empty or patient is here now', async ({ page, request }, testInfo) => {
  const s = await hospital(request, { vacantRooms: true });
  const room = s.rooms[0];
  await signIn(page, s);

  await openRoom(page, room);
  await expect(page.locator('#cleanForm')).toBeVisible();
  await expect(page.locator('#vacantMarkBtn')).toBeVisible();
  await markEmpty(page, testInfo);
  await expect(page.locator('#sendStatus')).toHaveText('✅ Sent to the office', { timeout: 30_000 });
  let list = await vacancies(request, s);
  expect(list.map((v) => [v.locationId, v.status])).toEqual([[room.id, 'VACANT']]);
  expect(list[0].photoUrl).toMatch(new RegExp(`^/images/uploads/${s.org.id}/`));
  expect(list[0].vacantByName).toBe(s.supName);

  // Scanned again: the room says it is empty and hides the form until the supervisor answers.
  await openRoom(page, room);
  await expect(page.locator('#vacantBanner')).toContainText(`by ${s.supName}. Is a patient in this room now?`);
  await expect(page.locator('#cleanForm')).toBeHidden();
  await expect(page.locator('#vacantMark')).toBeHidden();
  await page.getByRole('button', { name: 'Still empty, record cleaning' }).click();
  await expect(page.locator('#cleanForm')).toBeVisible();
  expect((await vacancies(request, s))[0].status).toBe('VACANT');

  // A cleaning of the empty room is accepted and shows as "cleaned since vacated".
  await page.locator('.cs-wrap:has(#shift) .cs-trigger').click();
  await page.locator('.cs-option', { hasText: 'General' }).click();
  const p = await cameraPhoto('IMG_101.jpg');
  const f = testInfo.outputPath(p.name); fs.writeFileSync(f, p.buffer);
  await page.locator('#photoInput').setInputFiles([f]);
  await expect(page.locator('#photoCount')).toHaveText('1', { timeout: 60_000 });
  await page.locator('#workerList label', { hasText: s.workers[0].name }).locator('input').check();
  await page.locator('#submitBtn').click();
  await page.locator('#_cfmYes').click();
  await expect(page.locator('#sendStatus')).toHaveText('✅ Sent to the office', { timeout: 60_000 });
  list = await vacancies(request, s);
  expect(list[0].status).toBe('VACANT');
  expect(list[0].cleanedSince).toBeTruthy();

  // A patient comes: one tap, no photo, and the form opens.
  await openRoom(page, room);
  await page.getByRole('button', { name: 'Patient is here now' }).click();
  await expect(page.locator('.toast', { hasText: 'Room marked occupied' }).last()).toBeVisible();
  await expect(page.locator('#cleanForm')).toBeVisible();
  await expect(page.locator('#vacantBanner')).toBeHidden();
  await expect.poll(async () => (await vacancies(request, s))[0].status, { timeout: 30_000 }).toBe('ENDED');
  await openRoom(page, room);
  await expect(page.locator('#vacantMarkBtn')).toBeVisible();
  await expect(page.locator('#vacantBanner')).toBeHidden();
});

test('no network: the mark waits on the phone with its press time and is sent later', async ({ page, context, request }, testInfo) => {
  const s = await hospital(request, { vacantRooms: true });
  const room = s.rooms[0];
  await signIn(page, s);
  await openRoom(page, room);
  await expect(page.locator('#vacantMarkBtn')).toBeVisible();

  await context.setOffline(true);
  const pressed = Date.now();
  await markEmpty(page, testInfo);
  await expect(page.locator('#outboxBadge')).toContainText('1 room update waiting to send');
  expect(await vacancies(request, s)).toEqual([]);
  await page.waitForTimeout(4000); // the phone holds it for a while

  await context.setOffline(false);
  await expect(page.locator('#outboxBadge')).toHaveCount(0, { timeout: 30_000 });
  const [v] = await vacancies(request, s);
  expect(v.status).toBe('VACANT');
  expect(Math.abs(new Date(v.vacantAt).getTime() - pressed)).toBeLessThan(3000); // when it was pressed, not when it arrived
  expect(new Date(v.createdAt).getTime() - pressed).toBeGreaterThan(3500);
});

test('switch off (as for the live hospital), or a room with no daily schedule: nothing new on the screen', async ({ page, request }) => {
  const off = await hospital(request);
  await signIn(page, off);
  await openRoom(page, off.rooms[0]);
  await expect(page.locator('#cleanForm')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#vacantMark')).toBeHidden();
  await expect(page.locator('#vacantBanner')).toBeHidden();

  const on = await hospital(request, { vacantRooms: true });
  await page.evaluate(() => localStorage.clear());
  await signIn(page, on);
  await openRoom(page, on.rooms[1]); // Ward 102 has no schedule
  await expect(page.locator('#cleanForm')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#vacantMark')).toBeHidden();
});

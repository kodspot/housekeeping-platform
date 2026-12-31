'use strict';

// Bug A20: in the admin attendance edit box, emptying both times and saving said "Attendance
// updated", but the server only replaces times and never removes them: the punches stayed.
// The page now says plainly that the times were not removed (the rest of the edit is saved).
const { test, expect } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok, todayIST } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.51' } });

test('emptying both times in the admin edit box says the times were not removed', async ({ page, request }) => {
  const s = await setupHospital(request);
  const h = { headers: auth(s.admin) };
  const [asha] = s.workers;
  const today = todayIST();
  // Asha worked 09:00-17:00 India time, entered by the admin.
  await ok(await request.post('/api/attendance/admin-edit-full', { ...h, data: {
    workerId: asha.id, date: today, targetShift: 'GENERAL', status: 'PRESENT', workShiftId: s.workShift.id,
    checkInTime: '09:00', checkOutTime: '17:00', editReason: 'test set-up'
  } }));
  const punches = async () => (await ok(await request.get(`/api/time-punch?date=${today}&shift=GENERAL&workerId=${asha.id}`, h))).count;
  expect(await punches()).toBe(2);

  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
  await page.goto(`/${s.org.slug}/hk/admin-attendance`);

  await page.locator('#dailyBody tr', { hasText: asha.name }).getByRole('button', { name: 'Edit' }).click();
  await expect(page.locator('#editAttCheckIn')).toHaveValue('09:00');
  await page.locator('#editAttCheckIn').fill('');
  await page.locator('#editAttCheckOut').fill('');
  await page.locator('#editAttReason').fill('times entered by mistake');
  await page.locator('#editAttSaveBtn').click();

  const toast = page.locator('.toast').last();
  await expect(toast).toBeVisible();
  expect(await punches()).toBe(2); // the punches stay: this box cannot remove them
  await expect(toast).toContainText('times were NOT removed');
});

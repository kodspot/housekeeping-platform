'use strict';

// Bugs A12 (admin part) and A13: the admin Attendance page took "today" and the edit box's
// punch times from the computer's own time zone. On a computer not set to India time it opened
// on the wrong day, and the edit box showed times shifted by the zone difference (the server
// reads them as India time, so saving any time change moved the punches). India time now.
const { test, expect } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok, todayIST } = require('./helpers');

test.use({ timezoneId: 'America/New_York', extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.53' } });

test('on a computer set to New York time the page opens on India\'s day and shows India times', async ({ page, request }) => {
  const s = await setupHospital(request);
  const [asha] = s.workers;
  const today = todayIST();
  const weekStart = new Date(Date.parse(today + 'T00:00:00Z') - 6 * 86400000).toISOString().slice(0, 10);
  // Asha worked 09:00-17:00 India time today.
  await ok(await request.post('/api/attendance/admin-edit-full', { headers: auth(s.admin), data: {
    workerId: asha.id, date: today, targetShift: 'GENERAL', status: 'PRESENT', workShiftId: s.workShift.id,
    checkInTime: '09:00', checkOutTime: '17:00', editReason: 'test set-up'
  } }));
  // 08:00 today in India is still yesterday evening in New York.
  await page.clock.setFixedTime(new Date(`${today}T08:00:00+05:30`));

  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
  await page.goto(`/${s.org.slug}/hk/admin-attendance`);

  // A12: today and the last 7 days, by India's date.
  await expect.soft(page.locator('#dailyDate')).toHaveValue(today);
  await expect.soft(page.locator('#reportFrom')).toHaveValue(weekStart);
  await expect.soft(page.locator('#reportTo')).toHaveValue(today);

  // A13 (whatever day the page opened on): the edit box shows the India times of the punches.
  await page.locator('#dailyDate').fill(today);
  await page.locator('#dailyBody tr', { hasText: asha.name }).filter({ hasText: 'PRESENT' }).getByRole('button', { name: 'Edit' }).click();
  await expect(page.locator('#editAttCheckIn')).toHaveValue('09:00');
  await expect(page.locator('#editAttCheckOut')).toHaveValue('17:00');
});

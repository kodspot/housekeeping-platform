'use strict';

// Bug A21: a worker who marks attendance by the room QR outside their work-shift hours gets the
// warning code "OUT_OF_WORK_SHIFT_WINDOW:<work shift>:<hour>h". The admin Attendance screen
// knew only the older code (OUT_OF_SHIFT...), so admins saw the raw code. It now reads
// "Marked outside work-shift hours (<work shift>, <hour>h)".
const { test, expect } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok, todayIST, minutesIST } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.52' } });

test('the admin sees a readable warning for a QR mark outside work-shift hours', async ({ page, request }) => {
  // A one-hour work shift six hours from now: marking now is outside it.
  const start = (Math.floor(minutesIST() / 60) + 6) % 24;
  const s = await setupHospital(request, { startHour: start, startMin: 0, endHour: (start + 1) % 24, endMin: 0 });
  const [asha] = s.workers;
  // Worker QR attendance runs only in the "advanced" attendance mode (set by the super admin).
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'advanced' } }));
  await ok(await request.post('/api/public/attendance/mark', { multipart: { locationCode: s.rooms[0].qrCode, workerId: asha.id, status: 'PRESENT' } }));
  const { records } = await ok(await request.get(`/api/attendance?date=${todayIST()}`, { headers: auth(s.admin) }));
  const flag = records.find((r) => r.worker.id === asha.id).fraudFlags.find((f) => f.startsWith('OUT_OF_WORK_SHIFT_WINDOW:'));
  const [, shiftName, hour] = flag.split(':'); // e.g. "Day shift", "23h"

  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
  await page.goto(`/${s.org.slug}/hk/admin-attendance`);

  const warning = page.locator('#dailyBody tr', { hasText: asha.name }).locator('.att-fraud');
  await expect(warning).toHaveText(`\u26a0 Marked outside work-shift hours (${shiftName}, ${hour})`);
});

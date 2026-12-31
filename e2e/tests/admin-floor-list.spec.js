'use strict';

// Bug A18: the admin Attendance screen's floor list ("Floor 1 — supervisor (workers)") added up
// every roster ever made for the floor. With "All Day Rounds" (the default) the page asked
// without the date, and the server named the supervisor once per roster. The list now shows the
// chosen day: each supervisor once, and how many different workers were on that floor that day.
const { test, expect } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok, todayIST } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.50' } });

test('the admin floor list shows the chosen day\'s supervisor and workers, each once', async ({ page, request }) => {
  const s = await setupHospital(request);
  const [asha, ravi, meena] = s.workers;
  const sup = (await ok(await request.post('/api/auth/login', { data: { email: s.supEmail, password: PASSWORD } }))).token;
  const today = todayIST();
  const yesterday = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  const roster = async (date, shift, workers) => {
    const r = await ok(await request.post('/api/duty-roster', { headers: auth(sup), data: { date, shift, locationId: s.floors[0].id } }));
    await ok(await request.put(`/api/duty-roster/${r.id}/workers`, { headers: auth(sup), data: { workerIds: workers.map((w) => w.id) } }));
  };
  // Yesterday Meena worked floor 1. Today the supervisor opened floor 1 in two rounds, Ravi in both.
  await roster(yesterday, 'MORNING', [meena]);
  await roster(today, 'MORNING', [asha, ravi]);
  await roster(today, 'EVENING', [ravi]);

  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);
  await page.goto(`/${s.org.slug}/hk/admin-attendance`);

  const floor1 = page.locator('#dailyFloor option', { hasText: 'Floor 1' });
  await expect(floor1).toHaveText(`Floor 1 \u2014 ${s.supName} (2)`); // today: Asha and Ravi

  await page.locator('#dailyDate').fill(yesterday);
  await expect(floor1).toHaveText(`Floor 1 \u2014 ${s.supName} (1)`); // yesterday: Meena
});

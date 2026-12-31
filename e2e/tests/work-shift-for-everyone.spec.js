'use strict';

// Owner's main rule, 31 Dec 2026: the work shift selected for the day decides. A supervisor
// selects it once for everyone and changes one person on their card; the next choice also
// changes the people already saved. Invented hours (8 to 10), basic mode (marks only).
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, PASSWORD, auth, ok } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.1.61' } });

test('one work shift for everyone, then one person changed; kept after the page is opened again', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);
  const h = { headers: auth(s.admin) };
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'basic' } }));
  const shift = async (name, startHour, endHour) => ok(await request.post('/api/work-shifts', { ...h, data: { name, startHour, startMin: 0, endHour, endMin: 0 } }));
  const short = await shift('Two hours', 8, 10), late = await shift('Late', 14, 22);
  const [asha, ravi, meena] = s.workers;

  await page.goto(`/${s.org.slug}/hk/supervisor-login`);
  await page.locator('#email').fill(s.supEmail);
  await page.locator('#password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/supervisor-scan/);
  await page.locator('#manualCode').fill(s.floors[0].qrCode);
  await page.getByRole('button', { name: 'Look Up' }).click();
  await page.getByRole('link', { name: "Workers' attendance" }).click();
  for (const w of s.workers) await page.locator('#wsList label', { hasText: w.name }).locator('input').check();
  await page.locator('#wsSaveBtn').click();
  await expect(page.locator('#workerModal')).toBeHidden();

  const card = (w) => page.locator(`#workShift_${w.id}`);
  const saved = async () => {
    const day = await ok(await request.get(`/api/attendance?date=${await page.locator('#dateSelect').inputValue()}&shift=GENERAL`, h));
    return Object.fromEntries(day.records.map((r) => [r.worker.id, r.workShift && r.workShift.name]));
  };
  await expect(card(asha), 'the usual one is suggested').toHaveValue(s.workShift.id);
  await page.getByLabel('Work shift for everyone').selectOption(short.id);
  for (const w of s.workers) await expect(card(w)).toHaveValue(short.id);
  await card(meena).selectOption(late.id);
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  await page.locator('#_cfmYes').click();
  await expect.poll(saved, { timeout: 30_000 }).toMatchObject({ [asha.id]: 'Two hours', [ravi.id]: 'Two hours', [meena.id]: 'Late' });

  await page.reload();
  await expect(page.getByLabel('Work shift for everyone')).toHaveValue(short.id);
  await expect(card(meena)).toHaveValue(late.id);
  await expect(card(asha)).toHaveValue(short.id);

  // The day changes for everyone: the people already saved change with it.
  await page.getByLabel('Work shift for everyone').selectOption(late.id);
  await expect(page.locator('#changedCount')).toHaveText('2 work shift changes');
  await page.getByRole('button', { name: 'Save Attendance' }).click();
  await page.locator('#_cfmYes').click();
  await expect.poll(saved, { timeout: 30_000 }).toMatchObject({ [asha.id]: 'Late', [ravi.id]: 'Late', [meena.id]: 'Late' });
});

'use strict';

// BUGS.md D4: a nursing report saved offline ("Saved offline. Will retry…") was thrown away
// when its first retry failed: the list of reports still to send was written back empty
// before any retry had finished.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, auth, ok } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.31' }, serviceWorkers: 'block' });

const waiting = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('kodspot_nursing_queue') || '[]').length);

test('a nursing report saved offline stays on the phone until it is really sent', async ({ page, request }) => {
  const s = await setupHospital(request);
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { enabledModules: ['hk', 'nursing'] } }));
  const room = s.rooms[0];
  // The nurse saved one report with no network earlier (what the form stores).
  await page.addInitScript((locationId) => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('kodspot_nursing_queue', JSON.stringify([{ savedAt: Date.now(),
        data: { locationId, issueType: 'SPILL', nurseName: 'Nurse Asha', nurseEmployeeId: '', description: 'Spill near bed 2' } }]));
    }
  }, room.id);

  // The page opens while the network still drops the request: the first retry fails.
  let sends = 0;
  await page.route('**/api/public/nursing-complaint', (r) => { sends++; return r.abort('internetdisconnected'); });
  await page.goto(`/s/${room.qrCode}`);
  await expect.poll(() => sends).toBe(1);
  await page.waitForTimeout(300);
  expect(await waiting(page), 'still waiting after a failed retry').toBe(1);

  // Network back: the next retry sends it and only then is it removed.
  await page.unroute('**/api/public/nursing-complaint');
  const sent = page.waitForResponse((r) => r.url().includes('/api/public/nursing-complaint'));
  await page.reload();
  const res = await sent;
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(() => waiting(page)).toBe(0);
});

'use strict';

// BUGS.md D3: QR self-attendance saved with no network ("Saved offline. Will submit
// automatically when connected.") was sent only if the page was still open at the moment the
// phone came back online. A worker who put the phone away was never marked.
const { test, expect, devices } = require('@playwright/test');
const { setupHospital, auth, ok } = require('./helpers');

test.use({ ...devices['Pixel 7'], extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.32' }, serviceWorkers: 'block' });

test('attendance saved offline is sent the next time the attendance page opens', async ({ page, request }) => {
  const s = await setupHospital(request);
  // QR self-attendance exists only in advanced mode.
  await ok(await request.patch(`/api/superadmin/organizations/${s.org.id}`, { headers: auth(s.owner), data: { attendanceMode: 'advanced' } }));
  const code = s.rooms[0].qrCode;
  // What the page stores when Asha marks herself with no network.
  await page.addInitScript(([locationCode, worker]) => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('kodspot_att_queue', JSON.stringify([{ locationCode, workerId: worker.id, workerName: worker.name,
        workShiftId: null, clientRequestId: 'att-' + Date.now() + '-offline01', savedAt: Date.now() }]));
    }
  }, [code, s.workers[0]]);

  const sent = page.waitForResponse((r) => r.url().includes('/api/public/attendance/mark'), { timeout: 10000 });
  await page.goto(`/a/${code}`);
  const res = await sent;
  expect(res.status(), await res.text()).toBeLessThan(300);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('kodspot_att_queue') || '[]').length)).toBe(0);
});

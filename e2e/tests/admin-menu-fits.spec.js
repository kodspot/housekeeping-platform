'use strict';

// Owner review 29 Dec 2026, issue 7 (BUGS.md Q9): the admin header. With every module on it has 13
// links. They must sit in one row without touching the bell and profile, or be behind the menu
// button: never cut off at the end of the row (Audit Logs and Settings were out of reach on a
// small laptop), and never moving from page to page.
const { test, expect } = require('@playwright/test');
const { setupHospital, PASSWORD, ok } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.63' } });

const ALL = ['Dashboard', 'Analytics', 'Locations', 'Workers', 'Supervisors', 'Cleaning', 'Tickets', 'Attendance', 'Work Shifts', 'AI Assistant', 'NABH', 'Audit Logs', 'Settings'];

test('the admin menu fits at every width, with all 13 links, and is complete when a page is drawn', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await setupHospital(request);
  const login = await ok(await request.post('/api/auth/login', { data: { email: s.adminEmail, password: PASSWORD } }));
  await page.addInitScript(({ token, user }) => {
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(user));
  }, login);
  // A hospital with every module: AI Assistant and NABH on.
  for (const path of ['**/api/ai/status', '**/api/nabh/status']) await page.route(path, (r) => r.fulfill({ json: { enabled: true } }));
  const open = async (name) => { await page.goto(`/${s.org.slug}/hk/${name}`); await expect(page.locator('#topbar-nav a')).toHaveCount(13); };
  await page.setViewportSize({ width: 1600, height: 900 });
  await open('admin-workers'); // the first page learns what the hospital has

  // Every later page: the whole menu is there before the server has said anything.
  await page.unroute('**/api/ai/status');
  await page.unroute('**/api/nabh/status');
  let release;
  const held = new Promise((r) => { release = r; });
  for (const path of ['**/api/ai/status', '**/api/nabh/status']) await page.route(path, async (r) => { await held; await r.fulfill({ json: { enabled: true } }); });
  await page.goto(`/${s.org.slug}/hk/admin-tickets`);
  await expect(page.locator('#topbar-nav a')).toHaveText(ALL);
  release();

  const measure = () => page.evaluate(() => {
    const nav = document.getElementById('topbar-nav');
    const links = [...nav.querySelectorAll('a')].map((a) => a.getBoundingClientRect());
    const right = document.querySelector('.topbar-right').getBoundingClientRect();
    const brand = document.querySelector('.topbar-brand').getBoundingClientRect();
    return {
      row: getComputedStyle(nav).flexDirection === 'row' && getComputedStyle(nav).display !== 'none',
      button: getComputedStyle(document.getElementById('nav-toggle')).display !== 'none',
      step: (document.querySelector('.topbar').className.match(/nav-(tight|tighter|menu)\b/) || ['roomy'])[0],
      lastRight: Math.round(Math.max(...links.map((l) => l.right))), rightLeft: Math.round(right.left),
      firstLeft: Math.round(links[0].left), brandRight: Math.round(brand.right),
      cut: nav.scrollWidth > nav.clientWidth + 1, oneLine: new Set(links.map((l) => Math.round(l.top))).size === 1
    };
  });
  // Whatever the computer's font: one whole row that ends before the bell and profile, or the menu button.
  const fitsOrButton = async (what) => {
    const m = await measure();
    if (m.row) {
      expect(m, `${what}: a whole row (${JSON.stringify(m)})`).toMatchObject({ button: false, cut: false, oneLine: true });
      expect(m.lastRight, `${what}: the last link ends before the bell and profile (${JSON.stringify(m)})`).toBeLessThanOrEqual(m.rightLeft - 4);
      expect(m.firstLeft, `${what}: the first link starts after the hospital's name`).toBeGreaterThanOrEqual(m.brandRight);
    } else {
      expect(m.button, `${what}: the menu button (${JSON.stringify(m)})`).toBe(true);
      await expect(page.locator('#topbar-nav a').first()).toBeHidden();
      await page.locator('#nav-toggle').click();
      for (const name of ['Dashboard', 'AI Assistant', 'Settings']) await expect(page.locator('#topbar-nav').getByRole('link', { name, exact: true })).toBeVisible();
      await page.locator('#nav-toggle').click();
    }
    return m;
  };

  const steps = {};
  for (const width of [1920, 1600, 1440, 1366, 1280, 1100]) {
    await page.setViewportSize({ width, height: 800 });
    await open('admin-tickets');
    steps[width] = (await fitsOrButton(`${width}px`)).step;
  }
  console.log('admin menu on this computer\'s font:', JSON.stringify(steps));
  expect(steps[1920], 'a full-size screen shows the roomy row').toBe('roomy');
  for (const width of [1024, 768, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await open('admin-tickets');
    expect(await fitsOrButton(`${width}px`), `${width}px: the menu button, as before`).toMatchObject({ row: false, button: true });
  }

  // A computer whose own font is wider (the app uses the system's font): the row steps down
  // or gives way to the menu button; it is never cut.
  const wide = {};
  for (const width of [1920, 1600, 1366, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await open('admin-tickets');
    await page.addStyleTag({ content: ':root { --font: Verdana, "DejaVu Sans", sans-serif; }' });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(300);
    wide[width] = (await fitsOrButton(`wider font, ${width}px`)).step;
  }
  console.log('admin menu with a wider font:', JSON.stringify(wide));
});

'use strict';

// Every screen opens and loads its data without an error, as the demo hospital's admin and
// supervisor and as a visitor. This is the wide, shallow check: a broken script, a missing
// file or a failing API call on ANY page fails here, including pages no journey test visits.
//
// It only reads (page loads and sign-ins), so it also runs against the dev server after each
// deploy (playwright.dev.config.js, .github/workflows/deploy-dev.yml), where it first checks
// that dev runs the commit that was just deployed. It refuses to run against production.
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect, devices } = require('@playwright/test');

const ON_DEV = !!process.env.DEV_BASE_URL;
// helpers.js needs the app's own libraries; the dev check installs only Playwright.
const PASSWORD = ON_DEV ? null : require('./helpers').PASSWORD;
const auth = (token) => ({ Authorization: `Bearer ${token}` });
async function ok(response) {
  if (!response.ok()) throw new Error(`${new URL(response.url()).pathname} -> ${response.status()}`);
  return response.json();
}
const DEMO_PASSWORD = ON_DEV ? process.env.DEMO_PASSWORD : PASSWORD;
// The robot hospital (seed-demo.js): people test the other demo hospitals by hand and may change
// their passwords (it happened on 28 Dec 2026 and stopped this check), nobody uses this one.
const SLUG = 'demo-robot-hospital';
const ADMIN = 'admin.robot@example.com';
const SUPERVISOR = 'supervisor1.robot@example.com';

const ADMIN_PAGES = ['admin-dashboard', 'admin-analytics', 'admin-locations', 'admin-workers', 'admin-supervisors',
  'admin-cleaning', 'admin-tickets', 'admin-attendance', 'admin-work-shifts', 'admin-qr-print', 'admin-audit-logs',
  'admin-settings', 'admin-floor-check-ins', 'admin-vacant-rooms', 'admin-weekly-offs', 'admin-employee', 'admin-nabh', 'admin-ai'];
const SUPERVISOR_PAGES = ['supervisor-scan', 'supervisor-my-day', 'supervisor-tickets', 'supervisor-attendance'];

// Failed requests that are known and listed in BUGS.md, or are a switched-off module.
const ALLOWED = [
  (f) => f.status === 404 && /\/api\/locations\/[^/]+\/schedule$/.test(f.path), // BUGS.md C9: a room without a schedule
  (f) => f.status === 403 && f.path.startsWith('/api/nabh/'), // NABH reports not switched on for the hospital
  (f) => ON_DEV && f.path.startsWith('/api/ai/') // the AI assistant is switched off on dev (no Google login there)
];

// Opens pages and collects what a user would call "broken": script errors, console errors,
// failed API calls and files that did not load.
function watch(page) {
  const problems = [];
  let where = 'start';
  // Pages stop themselves on purpose with `throw ''` (while they redirect): an empty message is not an error.
  page.on('pageerror', (e) => { if (e.message) problems.push(`${where}: script error: ${e.message}`); });
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) problems.push(`${where}: console error: ${m.text().slice(0, 200)}`); });
  page.on('response', (r) => {
    if (r.status() < 400) return;
    const f = { status: r.status(), path: new URL(r.url()).pathname };
    if (!ALLOWED.some((ok2) => ok2(f))) problems.push(`${where}: ${f.status} ${r.request().method()} ${f.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`);
  });
  page.on('requestfailed', (r) => { if (!/ERR_ABORTED/.test(r.failure()?.errorText || '')) problems.push(`${where}: did not load: ${new URL(r.url()).pathname} (${r.failure()?.errorText})`); });
  return {
    problems,
    async open(name, url, check) {
      where = name;
      await page.goto(url);
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => problems.push(`${name}: still loading after 30 s`));
      if (check) await check().catch((e) => problems.push(`${name}: ${String(e.message).split('\n')[0]}`));
    }
  };
}

// Signing in. On a PC and in CI the real sign-in page is used (it is part of what is checked).
// On the dev server the password must never reach a public log, report or screenshot: the
// sign-in is made as an API call (its body is not recorded) and the session is handed to the page.
async function signIn(page, request, { email, loginPage, landing, keys }) {
  if (!ON_DEV && !process.env.PAGES_API_SIGN_IN) { // PAGES_API_SIGN_IN=1 tries the dev way on a PC
    await page.goto(`/${SLUG}/hk/${loginPage}`);
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(DEMO_PASSWORD);
    await page.getByRole('button', { name: 'Sign In' }).click();
    await expect(page).toHaveURL(new RegExp(landing));
    return;
  }
  const res = await request.post('/api/auth/login', { data: { email, password: DEMO_PASSWORD } });
  if (!res.ok()) throw new Error(`sign-in as ${email} -> ${res.status()}`);
  const data = await res.json();
  await page.addInitScript(({ k, token, user, slug }) => {
    localStorage.setItem(k.token, token);
    localStorage.setItem(k.user, JSON.stringify(user));
    localStorage.setItem('activeModule', 'hk');
    localStorage.setItem('orgSlug', slug);
  }, { k: keys, token: data.token, user: data.user, slug: SLUG });
}

test.use({ extraHTTPHeaders: ON_DEV ? {} : { 'X-Forwarded-For': '10.99.0.40' } });
test.describe.configure({ mode: 'serial' });

let roomCode;

test('the server is the one expected, and the demo hospital is there', async ({ request, baseURL }) => {
  expect(new URL(baseURL).hostname, 'this check never runs against production').not.toBe('app.kodspot.in');
  const live = await ok(await request.get('/api/health/live'));
  expect(live.status).toBe('ok');
  // After a dev deploy: the server must run the commit that was just deployed.
  if (process.env.EXPECT_COMMIT) expect(live.commit, 'commit running on the server').toBe(process.env.EXPECT_COMMIT);

  let login = await request.post('/api/auth/login', { data: { email: ADMIN, password: DEMO_PASSWORD } });
  if (!login.ok() && !ON_DEV) {
    // Run alone on a PC (demo-seed.spec.js has not run): build the demo hospitals first.
    const appEnv = require('../playwright.config').webServer.find((s) => s.command === 'node index.js').env;
    const boot = await request.post('/api/auth/bootstrap', { data: { adminKey: appEnv.ADMIN_KEY, name: 'E2E Owner', email: 'owner@example.invalid', password: PASSWORD } });
    if (boot.status() !== 409) await ok(boot);
    execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'apps', 'api', 'scripts', 'seed-demo.js')],
      { env: { ...process.env, ...appEnv, DEMO_PASSWORD: PASSWORD, DEMO_DAYS: '3' }, stdio: ['ignore', 'pipe', 'pipe'] });
    login = await request.post('/api/auth/login', { data: { email: ADMIN, password: DEMO_PASSWORD } });
  }
  const { token } = await ok(login);
  const locations = await ok(await request.get('/api/locations', { headers: auth(token) }));
  const room = (locations.locations || locations).find((l) => l.type === 'ROOM' && l.isActive !== false);
  expect(room, 'a demo room to scan').toBeTruthy();
  roomCode = room.qrCode;
});

test('admin: every screen opens and loads its data', async ({ page, request }) => {
  test.setTimeout(240_000);
  const w = watch(page);
  await signIn(page, request, { email: ADMIN, loginPage: 'admin-login', landing: 'admin-dashboard', keys: { token: 'token', user: 'user' } });
  for (const name of ADMIN_PAGES) {
    await w.open(name, `/${SLUG}/hk/${name}`, async () => {
      await expect(page, 'stays on the page (not sent back to sign-in)').toHaveURL(new RegExp(name));
      await expect(page.locator('#topbar-nav a').first(), 'the menu is drawn').toBeVisible();
      await expect(page.locator('.loading:visible, .skeleton:visible'), 'nothing is still "Loading…"').toHaveCount(0);
    });
  }
  expect(w.problems, 'problems on admin screens').toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: devices['Pixel 7'].viewport, userAgent: devices['Pixel 7'].userAgent, isMobile: true, hasTouch: true });

  test('supervisor: every screen opens and loads its data', async ({ page, request }) => {
    test.setTimeout(180_000);
    const w = watch(page);
    await signIn(page, request, { email: SUPERVISOR, loginPage: 'supervisor-login', landing: 'supervisor-scan', keys: { token: 'sup_token', user: 'sup_user' } });
    for (const name of SUPERVISOR_PAGES) {
      await w.open(name, `/${SLUG}/hk/${name}`, async () => {
        await expect(page, 'stays on the page (not sent back to sign-in)').toHaveURL(new RegExp(name));
      });
    }
    // A scanned room opens the cleaning form with its rounds and workers.
    await w.open('room QR → cleaning screen', `/s/${roomCode}`, async () => {
      await expect(page).toHaveURL(/supervisor-clean/);
      await expect(page.locator('#locName')).not.toHaveText('Loading…');
      // The form, or the floor check-in prompt when the hospital asks for one first.
      await expect(page.locator('#submitBtn:visible, #checkInGate:visible')).toHaveCount(1);
    });
    expect(w.problems, 'problems on supervisor screens').toEqual([]);
  });

  test('visitor and worker: the QR screens and public pages open', async ({ page }) => {
    const w = watch(page);
    await w.open('room QR as a visitor', `/s/${roomCode}`, async () => {
      await expect(page.locator('body')).toContainText(/complaint|feedback|issue/i);
    });
    await w.open('attendance QR', `/a/${roomCode}`);
    await w.open('hospital home', `/${SLUG}`);
    await w.open('privacy', '/privacy');
    await w.open('terms', '/terms');
    await w.open('admin sign-in', `/${SLUG}/hk/admin-login`, async () => { await expect(page.locator('#email')).toBeVisible(); });
    expect(w.problems, 'problems on public screens').toEqual([]);
  });
});

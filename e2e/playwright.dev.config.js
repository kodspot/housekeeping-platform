'use strict';

// The checks against the dev server, run by .github/workflows/deploy-dev.yml after each deploy,
// or by hand: every screen opens (tests/pages-open.spec.js) and one everyday journey
// (tests/dev-journey.spec.js).
//   DEV_BASE_URL=https://app.dev.kodspot.in DEMO_PASSWORD=... npx playwright test -c playwright.dev.config.js
// It starts no app and no database; it writes only in the robot demo hospital (demo-robot-hospital).
const { defineConfig, devices } = require('@playwright/test');

const baseURL = process.env.DEV_BASE_URL;
if (!baseURL) throw new Error('DEV_BASE_URL is not set');
if (new URL(baseURL).hostname === 'app.kodspot.in') throw new Error('This check does not run against production.');
if (!process.env.DEMO_PASSWORD) throw new Error('DEMO_PASSWORD is not set');

module.exports = defineConfig({
  testDir: './tests',
  testMatch: ['pages-open.spec.js', 'dev-journey.spec.js'],
  workers: 1,
  retries: 1, // a real server on a real network: one retry, and the report says when it was needed
  timeout: 120_000,
  expect: { timeout: 15_000 },
  // This repository and its Actions logs are public. No trace and no HTML report (both record what
  // a test types and sends); only the list of results and a screenshot of a failed screen.
  reporter: [['list']],
  use: { baseURL, actionTimeout: 20_000, trace: 'off', video: 'off', screenshot: 'only-on-failure', timezoneId: 'Asia/Kolkata', locale: 'en-IN' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
});

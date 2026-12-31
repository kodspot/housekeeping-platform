'use strict';

// End-to-end tests. They start their own copy of the app against a throwaway
// database and a fake photo bucket, then create every hospital, user and photo
// they need. They never talk to the dev or production servers.
//
//   npx playwright test         (starts a throwaway local database, local-db.js)
//   E2E_DATABASE_URL=postgresql://ci:ci@127.0.0.1:5432/ci npx playwright test
const path = require('node:path');
const { defineConfig, devices } = require('@playwright/test');

const ownDb = !process.env.E2E_DATABASE_URL;
const dbUrl = process.env.E2E_DATABASE_URL || 'postgresql://e2e:e2e@127.0.0.1:25432/e2e';
// The tests write and delete data freely, so only a database on this machine is accepted.
if (!['127.0.0.1', 'localhost'].includes(new URL(dbUrl).hostname)) {
  throw new Error('E2E_DATABASE_URL must point at 127.0.0.1 or localhost.');
}

const APP_PORT = 23100; // not 3100: another local project on this PC uses it
const S3_PORT = 9090;
const baseURL = `http://127.0.0.1:${APP_PORT}`;
// Test-only values, not secrets: this app instance exists only while the tests run.
const ADMIN_KEY = 'e2e-admin-key';
process.env.E2E_ADMIN_KEY = ADMIN_KEY;

module.exports = defineConfig({
  testDir: './tests',
  workers: 1, // one shared database; each file is a journey whose steps run in order
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list', { printSteps: true }], ['html', { open: 'never' }]] : [['list', { printSteps: true }]],
  // Pages work out "today" from the phone's clock; the hospitals are in India.
  use: { baseURL, actionTimeout: 15_000, trace: 'retain-on-failure', screenshot: 'only-on-failure', timezoneId: 'Asia/Kolkata', locale: 'en-IN' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Started in this order; each waits for the one before it.
  webServer: [
    ...(ownDb ? [{ command: 'node local-db.js', url: 'http://127.0.0.1:25433/', reuseExistingServer: false, timeout: 120_000 }] : []),
    { command: 'node fake-s3.js', port: S3_PORT, reuseExistingServer: false, env: { FAKE_S3_PORT: String(S3_PORT) } },
    {
      command: 'node index.js',
      cwd: path.join(__dirname, '..', 'apps', 'api'),
      url: `${baseURL}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: process.env.E2E_APP_LOGS ? 'pipe' : 'ignore', // E2E_APP_LOGS=1 prints the app's request log
      env: {
        NODE_ENV: 'test',
        TZ: 'Asia/Kolkata',
        PORT: String(APP_PORT),
        APP_URL: baseURL,
        DATABASE_URL: dbUrl,
        JWT_SECRET: 'e2e-jwt-secret-e2e-jwt-secret-e2e',
        COOKIE_SECRET: 'e2e-cookie-secret-e2e-cookie-secret',
        ADMIN_KEY,
        ADMIN_RATE_LIMIT_MAX: '1000',
        // The app's own defaults, stated here so a developer's .env cannot change them.
        RATE_LIMIT_MAX: '1000',
        RATE_LIMIT_WINDOW: '60000',
        R2_ACCOUNT_ID: 'e2e',
        R2_ACCESS_KEY_ID: 'e2e',
        R2_SECRET_ACCESS_KEY: 'e2e',
        R2_BUCKET_NAME: 'e2e-bucket',
        S3_ENDPOINT: `http://127.0.0.1:${S3_PORT}`,
        S3_REGION: 'ap-south-1',
        // Set to empty on purpose: a developer's own .env must not switch on
        // real email, alerts or AI while the tests run.
        VERTEX_AI_ENABLED: 'false',
        SES_SMTP_HOST: '',
        SES_SMTP_USER: '',
        SES_SMTP_PASS: '',
        SLACK_WEBHOOK_URL: '',
        ALERT_WEBHOOK_URL: '',
        ALERT_TELEGRAM_BOT_TOKEN: '',
        ALERT_TELEGRAM_CHAT_ID: '',
      },
    },
  ],
});

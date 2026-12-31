'use strict';

// A throwaway PostgreSQL 15 (the production version, in UTC like production) for running the tests on a
// developer's PC with no Docker. playwright.config.js starts it when
// E2E_DATABASE_URL is not set. Every start is a fresh, empty database with the
// app's migrations applied; nothing is kept. CI uses its own database service.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const EmbeddedPostgres = require('embedded-postgres').default;

// Below 49152: Windows reserves blocks of higher ports for its virtual machines. playwright.config.js uses the same port.
const PG_PORT = 25432;
const READY_PORT = PG_PORT + 1;
const DATA_DIR = path.join(__dirname, '.local-db');
const URL = `postgresql://e2e:e2e@127.0.0.1:${PG_PORT}/e2e`;

(async () => {
  // A previous run that was killed leaves its files behind; start clean.
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({ databaseDir: DATA_DIR, user: 'e2e', password: 'e2e', port: PG_PORT, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'timezone=UTC', '-c', 'max_connections=400'], onLog: process.env.LOCAL_DB_DEBUG ? console.log : () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('e2e');
  const api = path.join(__dirname, '..', 'apps', 'api');
  execFileSync(process.execPath, [path.join(api, 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], {
    cwd: api,
    env: { ...process.env, DATABASE_URL: URL },
    stdio: 'ignore',
  });
  // Playwright waits for this address before it starts the app.
  http.createServer((req, res) => res.end('ready')).listen(READY_PORT, '127.0.0.1');
  console.log(`local test database ready on port ${PG_PORT}`);

  const stop = async () => { await pg.stop().catch(() => {}); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch((err) => { console.error('local test database failed:', err && err.message ? err.message : err); process.exit(1); });


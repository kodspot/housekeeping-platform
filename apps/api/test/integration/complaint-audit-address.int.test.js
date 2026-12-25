'use strict';

// Master audit M56. A visitor's complaint and a nurse's report from the room QR need no login,
// so the audit row is the only trace of who sent them. The complaint row had neither the
// sender's address nor the browser text, the nursing row only the address, so complaint spam
// could not be traced. Both rows now keep both, the browser text cut to 200 characters (as the
// public attendance rows do), in the room's own hospital only.
//
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const UA = 'Mozilla/5.0 (Linux; Android 10; K) Chrome/120 Mobile ' + 'x'.repeat(300);
let prisma;
let app;
let org;
let room;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  org = await prisma.organization.create({ data: { name: 'Audit Address Hospital', slug: `m56-${tag}`, enabledModules: ['hk', 'nursing'] } });
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 1', type: 'ROOM', qrCode: `M56${tag.toUpperCase()}` } });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

const FORMS = [
  ['/api/public/complaint', 'ticket_public_create', () => ({ locationId: room.id, issueType: 'OTHER', description: 'Tap leaking' })],
  ['/api/public/nursing-complaint', 'ticket_nursing_create', () => ({ locationId: room.id, issueType: 'SPILL', nurseName: 'Nurse Asha' })]
];

for (const [url, action, body] of FORMS) {
  test(`${url}: the audit row keeps the sender's address and browser`, { skip }, async () => {
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    const res = await app.inject({ method: 'POST', url, payload: body(), headers: { 'user-agent': UA }, remoteAddress: ip });
    assert.ok(res.statusCode < 300, `${res.statusCode} ${res.body.slice(0, 120)}`);
    const rows = await prisma.auditLog.findMany({ where: { action, entityId: res.json().ticket.id } });
    assert.equal(rows.length, 1, 'one row, in no other hospital');
    assert.equal(rows[0].orgId, org.id, 'the room\'s own hospital');
    assert.equal(rows[0].ipAddress, ip);
    assert.equal(rows[0].userAgent, UA.slice(0, 200));
  });
}

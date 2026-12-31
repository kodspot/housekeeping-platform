'use strict';

// Review admin-reports-4: before the first round of the day has started, the organisation PDF
// (dashboard Export PDF) said "No active cleaning schedules configured." for a hospital that has
// schedules, because rounds not started yet are left out of today's table (bug R2). The dashboard
// tile says "No round has started yet today"; the PDF now says the same.
//
//   Night round 20:00-06:00 and Morning 08:00-14:00 (as the night demo hospital); 17 Sep 07:00.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

const RealDate = Date;
const at = (s) => new RealDate(s.replace(' ', 'T') + ':00+05:30');
let now = at('2026-09-17 07:00');
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(now.getTime()); else super(...args); }
  static now() { return now.getTime(); }
}

let prisma, app, token;

// The words drawn on the PDF's pages: pdfkit writes text as hex strings inside compressed streams.
function pdfText(buf) {
  let text = '';
  const raw = buf.toString('latin1');
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    let body;
    try { body = zlib.inflateSync(buf.subarray(start, end)).toString('latin1'); } catch { continue; } // not a compressed stream (images, fonts)
    for (const h of body.match(/<[0-9a-fA-F]+>/g) || []) text += Buffer.from(h.slice(1, -1), 'hex').toString('latin1');
  }
  return text;
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Early PDF Hospital', slug: `early-pdf-${tag}` } });
  const orgId = org.id;
  const admin = await prisma.user.create({ data: { orgId, name: 'Admin', email: `adm-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  await prisma.shiftConfig.createMany({ data: [
    { orgId, shift: 'MORNING', startHour: 8, endHour: 14 },
    { orgId, shift: 'NIGHT', startHour: 20, endHour: 6 }
  ] });
  const r = await prisma.location.create({ data: { orgId, name: 'Room A', type: 'ROOM', qrCode: `EP${tag.toUpperCase()}` } });
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: r.id, frequency: 'TWICE_DAILY', shifts: ['MORNING', 'EVENING'] } });

  global.Date = FixedDate;
  token = require('jsonwebtoken').sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '7d' });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (app) await app.close();
  if (prisma) await prisma.$disconnect();
});

test('07:00, schedules exist but no round has started: the PDF says so, not "no schedules"', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/reports/full?from=2026-09-17&to=2026-09-17', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const text = pdfText(res.rawPayload);
  assert.match(text, /Shift Progress/, 'the PDF text was read');
  assert.doesNotMatch(text, /No active cleaning schedules configured/);
  assert.match(text, /No round has started yet today/);
});

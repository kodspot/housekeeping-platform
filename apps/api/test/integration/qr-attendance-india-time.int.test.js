'use strict';

// Bug C11 (attendance QR part): a worker's own attendance mark through the room QR took its day
// and its "outside the work shift" check from the server's own clock setting, not India time. It
// was right only because the container sets TZ=Asia/Kolkata; a server started without it (a move,
// a tool, a test) filed a 01:30 mark under the day before and flagged it as outside the shift.
// The server clock is forced to UTC here, whatever the test run's own zone.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

// 01:30 India time on 17 Sep 2026 = 20:00 UTC on 16 Sep.
const FIXED_NOW = Date.parse('2026-09-16T20:00:00.000Z');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}
const realTZ = process.env.TZ;

let prisma, app, room, worker;

before(async () => {
  if (skip) return;
  process.env.TZ = 'UTC';
  global.Date = FixedDate;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'QR Night Hospital', slug: `qr-night-${tag}`, enabledModules: ['hk'], attendanceMode: 'advanced' } });
  await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `qr-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
  const night = await prisma.workShift.create({ data: { orgId: org.id, name: `Night ${tag}`, startHour: 0, startMin: 0, endHour: 6, endMin: 0 } });
  worker = await prisma.worker.create({ data: { orgId: org.id, name: 'Asha', workShiftId: night.id } });
  room = await prisma.location.create({ data: { orgId: org.id, name: 'Ward 3', type: 'ROOM', qrCode: `QRN${tag.toUpperCase()}` } });
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  global.Date = RealDate;
  if (realTZ === undefined) delete process.env.TZ; else process.env.TZ = realTZ;
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
});

function markForm(fields) {
  const boundary = `----qr${crypto.randomUUID()}`;
  const body = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`;
  return { payload: Buffer.from(body), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('a mark at 01:30 India time is filed under the India date and is inside a 00:00-06:00 work shift', { skip }, async () => {
  const f = markForm({ locationCode: room.qrCode, workerId: worker.id, status: 'PRESENT' });
  const res = await app.inject({ method: 'POST', url: '/api/public/attendance/mark', payload: f.payload, headers: f.headers });
  assert.equal(res.statusCode, 200, res.body);
  const rows = await prisma.attendance.findMany({ where: { workerId: worker.id }, select: { date: true, fraudFlags: true } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date.toISOString().slice(0, 10), '2026-09-17', 'the India date of the mark');
  assert.deepEqual(rows[0].fraudFlags.filter((x) => x.startsWith('OUT_OF_WORK_SHIFT_WINDOW')), [], 'inside the work shift by India time');
});

test('the worker list for the QR shows the marks of the India date', { skip }, async () => {
  // Ravi was marked by a supervisor for 17 Sep (the India date at 01:30).
  const ravi = await prisma.worker.create({ data: { orgId: room.orgId, name: 'Ravi' } });
  const admin = await prisma.user.findFirst({ where: { orgId: room.orgId, role: 'ADMIN' } });
  await prisma.attendance.create({ data: { orgId: room.orgId, workerId: ravi.id, markedById: admin.id, date: new Date('2026-09-17T00:00:00Z'), shift: 'GENERAL', status: 'PRESENT', source: 'supervisor' } });
  const res = await app.inject({ method: 'GET', url: `/api/public/attendance/workers?locationCode=${room.qrCode}` });
  assert.equal(res.statusCode, 200, res.body);
  const me = (res.json().workers || []).find((w) => w.id === ravi.id);
  assert.ok(me, 'the worker is listed');
  assert.equal(me.marked && me.marked.status, 'PRESENT', "today's mark (India date) is shown");
});

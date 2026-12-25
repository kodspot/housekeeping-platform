'use strict';

// Bug I2: the AI assistant showed numbers capped by a query limit as totals: a busy day
// with 230 cleanings gave the AI writer "200 cleaned", 25 open complaints were "20" (or
// "15", or "5" for one room), 39 late cleanings were "30", and a worker or supervisor with
// 25+ cleanings this week had "20 this week".
// Scenario: a busy hospital today: 230 cleanings in 3 rooms by one supervisor (39 late,
// 15 flagged), one worker on 25 of them (4 late, 3 flagged), 25 open complaints in Room 1.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, ai, orgId;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ai = require('../../src/routes/ai').dataForTests;

  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name: 'Busy Capital Hospital', slug: `ai-cap-${tag}` } });
  orgId = org.id;
  const sup = await prisma.user.create({ data: { orgId, name: 'Sup Capital', role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const rooms = [];
  for (let i = 1; i <= 3; i++) rooms.push(await prisma.location.create({ data: { orgId, name: `Room ${i}`, type: 'ROOM', qrCode: `AICAP-${tag}-${i}` } }));
  const worker = await prisma.worker.create({ data: { orgId, name: 'Capworker Rani' } });
  const now = Date.now();
  await prisma.cleaningRecord.createMany({
    data: Array.from({ length: 205 }, (_, i) => ({
      orgId, locationId: rooms[i % 3].id, supervisorId: sup.id, shift: 'MORNING',
      isLate: i < 35, status: i >= 35 && i < 47 ? 'FLAGGED' : 'SUBMITTED', cleanedAt: new Date(now - 1000)
    }))
  });
  for (let i = 0; i < 25; i++) {
    await prisma.cleaningRecord.create({
      data: {
        orgId, locationId: rooms[0].id, supervisorId: sup.id, isLate: i < 4, status: i >= 4 && i < 7 ? 'FLAGGED' : 'SUBMITTED',
        cleanedAt: new Date(now - 1000), workers: { connect: [{ id: worker.id }] }
      }
    });
  }
  await prisma.ticket.createMany({ data: Array.from({ length: 25 }, (_, i) => ({ orgId, locationId: rooms[0].id, title: `Complaint ${i}` })) });
});

after(async () => { if (prisma) await prisma.$disconnect(); });

test('open complaints: the real total, not the 20 loaded', { skip }, async () => {
  assert.match(await ai.sqlTicketsSummary(orgId), /\*\*Open Tickets:\*\* 25\n/);
  assert.match(await ai.sqlTicketsSummary(orgId), /- NORMAL: \*\*25\*\*/);
});

test('one room\'s open complaints: the real total, not the 5 listed', { skip }, async () => {
  assert.match(await ai.sqlRoomInfo(orgId, 'Room 1 status'), /\*\*Open Tickets \(25\):\*\*/);
});

test('late cleanings today: the real total, not the 30 loaded', { skip }, async () => {
  const md = await ai.sqlLateSubmissions(orgId);
  assert.match(md, /Late Submissions Today \(39\)/);
  assert.match(md, /- MORNING: \*\*35\*\* late/);
  assert.match(md, /- GENERAL: \*\*4\*\* late/);
  assert.match(md, /_\.\.\.and 24 more_/);
});

test('a worker\'s and a supervisor\'s week: the real totals, not 20', { skip }, async () => {
  const w = await ai.sqlPersonInfo(orgId, 'details of Capworker Rani');
  assert.match(w, /25 cleanings \(all-time\), 25 this week/);
  assert.match(w, /Flagged \(7d\): \*\*3\*\*/);
  assert.match(w, /Late \(7d\): \*\*4\*\*/);
  const s = await ai.sqlPersonInfo(orgId, 'details of Sup Capital');
  assert.match(s, /230 records supervised \(all-time\), 230 this week/);
  assert.match(s, /Late submissions \(7d\): \*\*39\*\*/);
});

test('the data the AI writer reads: the real totals, not 200 cleanings and 15 complaints', { skip }, async () => {
  const ctx = await ai.buildOrgDataContext(orgId);
  assert.match(ctx, /Locations: 3 total, 230 cleaned, 0 pending/);
  assert.match(ctx, /Late submissions: 39 \((MORNING: 35, GENERAL: 4|GENERAL: 4, MORNING: 35)\)/);
  assert.match(ctx, /Flagged: 15\n/);
  assert.match(ctx, /Shift breakdown: (MORNING: 205, GENERAL: 25|GENERAL: 25, MORNING: 205)/);
  assert.match(ctx, /Top supervisors today: Sup Capital \(230\)/);
  assert.match(ctx, /OPEN TICKETS \(25\):\n- By priority: NORMAL: 25/);
});

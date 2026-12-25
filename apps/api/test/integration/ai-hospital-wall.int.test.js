'use strict';

// Hospital wall (CLAUDE.md rule 4): every AI query is limited to the asking hospital.
// The AI answers about one worker, supervisor or room looked up that person's or room's
// records by id only. The ids come from the hospital's own lists, so this is hardening:
// rows of another hospital that point at this hospital's worker, supervisor or room
// (bad data) must never be counted or named in this hospital's answers.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, ai, orgA;

async function hospital(name) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name, slug: `ai-wall-${tag}` } });
  const sup = await prisma.user.create({ data: { orgId: org.id, name: `${name} Sup`, role: 'SUPERVISOR', email: `sup-${tag}@example.invalid`, passwordHash: 'x' } });
  const room = (n) => prisma.location.create({ data: { orgId: org.id, name: n, type: 'ROOM', qrCode: `AIWALL-${tag}-${n.replace(/\W/g, '')}` } });
  return { orgId: org.id, sup, room };
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ai = require('../../src/routes/ai').dataForTests;

  const a = await hospital('Wallcare');
  orgA = a.orgId;
  const room7 = await a.room('Room 7');
  const room8 = await a.room('Room 8');
  const meena = await prisma.worker.create({ data: { orgId: orgA, name: 'Meenakshi Wall' } });
  const now = Date.now();
  for (let i = 1; i <= 2; i++) {
    await prisma.cleaningRecord.create({ data: { orgId: orgA, locationId: room7.id, supervisorId: a.sup.id, cleanedAt: new Date(now - i * 60000), workers: { connect: [{ id: meena.id }] } } });
  }

  // Another hospital's rows pointing at hospital A's worker, supervisor and room.
  const b = await hospital('Otherbay');
  await prisma.cleaningRecord.create({ data: { orgId: b.orgId, locationId: room7.id, supervisorId: a.sup.id, cleanedAt: new Date(now - 3 * 60000), workers: { connect: [{ id: meena.id }] } } });
  await prisma.ticket.create({ data: { orgId: b.orgId, locationId: room7.id, title: 'Otherbay complaint' } });
  // A hospital-A record naming hospital B's supervisor.
  await prisma.cleaningRecord.create({ data: { orgId: orgA, locationId: room8.id, supervisorId: b.sup.id, cleanedAt: new Date(now - 4 * 60000) } });
});

after(async () => { if (prisma) await prisma.$disconnect(); });

test('a worker\'s answer counts only this hospital\'s records', { skip }, async () => {
  const md = await ai.sqlPersonInfo(orgA, 'details of Meenakshi Wall');
  assert.match(md, /Worker: Meenakshi Wall/);
  assert.match(md, /2 cleanings \(all-time\), 2 this week/);
});

test('a supervisor\'s answer counts only this hospital\'s records', { skip }, async () => {
  const md = await ai.sqlPersonInfo(orgA, 'details of Wallcare Sup');
  assert.match(md, /Supervisor: Wallcare Sup/);
  assert.match(md, /2 records supervised \(all-time\), 2 this week/);
});

test('a room\'s answer counts only this hospital\'s records and complaints', { skip }, async () => {
  const md = await ai.sqlRoomInfo(orgA, 'Room 7 status');
  assert.match(md, /Last 7 Days:\*\* 2 cleaning records/);
  assert.doesNotMatch(md, /Otherbay/);
});

test('supervisor activity never names another hospital\'s user', { skip }, async () => {
  const rows = await ai.fetchSupervisorsData(orgA);
  assert.ok(!rows.some(r => r.name === 'Otherbay Sup'), JSON.stringify(rows));
});

test('the room board counts only this hospital\'s records', { skip }, async () => {
  const room7 = (await ai.fetchRoomStatusData(orgA)).find(r => r.name === 'Room 7');
  assert.equal(room7.completedShifts.length, 2);
});

'use strict';

// Bug I10: "Show supervisor performance" in the AI assistant asked Prisma for supervisorId
// "not null", but supervisorId is a required field, so Prisma refused the query (as in R9)
// and the answer never came. Scenario: this week Sup A checked 3 rooms and Sup B 1; the
// admin asks for supervisor activity and expects both, busiest first. Another hospital's
// supervisor is never listed.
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

async function seedHospital(name, sups) {
  const tag = crypto.randomUUID().slice(0, 8);
  const org = await prisma.organization.create({ data: { name, slug: `ai-sup-${tag}` } });
  const room = await prisma.location.create({ data: { orgId: org.id, name: 'Room 1', type: 'ROOM', qrCode: `AISUP-${tag}` } });
  for (const [supName, count] of sups) {
    const sup = await prisma.user.create({ data: { orgId: org.id, name: supName, role: 'SUPERVISOR', email: `${supName.replace(' ', '')}-${tag}@example.invalid`, passwordHash: 'x' } });
    for (let i = 0; i < count; i++) {
      await prisma.cleaningRecord.create({ data: { orgId: org.id, locationId: room.id, supervisorId: sup.id, cleanedAt: new Date(Date.now() - (i + 1) * 3600000) } });
    }
  }
  return org.id;
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  ai = require('../../src/routes/ai').dataForTests;
  orgId = await seedHospital('AI Supervisor Hospital', [['Sup A', 3], ['Sup B', 1]]);
  await seedHospital('Other Hospital', [['Sup Other', 5]]);
});

after(async () => { if (prisma) await prisma.$disconnect(); });

test('supervisor activity lists this week\'s supervisors, busiest first', { skip }, async () => {
  const rows = await ai.fetchSupervisorsData(orgId);
  assert.deepEqual(rows.map(r => [r.name, r.recordCount]), [['Sup A', 3], ['Sup B', 1]]);
});

'use strict';

// BUGS.md S5: a worker's Aadhaar number and blood group are stored encrypted, a supervisor's
// were stored as typed, in the supervisor's login record and in their staff record, and
// both the old and the new Aadhaar number were written into the audit log on every change.
// Supervisors now get the same protection. Old rows stored as typed keep working and are
// encrypted the next time they are saved.
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.DATA_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex'); // as on a server with encryption switched on
const { startApp, stopApp, seedHospital, inject } = require('./wall-helpers');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, A;
const admin = (method, url, payload) => inject({ method, url, payload, headers: { authorization: `Bearer ${A.tokens.ADMIN}` } });
const looksEncrypted = (v) => typeof v === 'string' && /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/.test(v);
const AADHAAR = '4321 8765 2109', NEW_AADHAAR = '9999 0000 1111';
// The whole number, typed with or without spaces. (Four digits alone also turn up by chance in the
// rows' random ids and e-mail: about one run in a hundred failed on dev's deploy gate, 25 Dec.)
const holds = (text, number) => text.includes(number) || text.includes(number.replace(/ /g, ''));

before(async () => {
  if (skip) return;
  await startApp();
  ({ prisma } = require('../../src/lib/prisma'));
  A = await seedHospital('A');
});
after(stopApp);

test('a new supervisor: stored encrypted in both records, shown as typed', { skip }, async () => {
  const email = `enc-${crypto.randomUUID().slice(0, 8)}@example.invalid`;
  const res = await admin('POST', '/api/supervisors', { name: 'Encrypted Sup', email, password: 'Wall-Test-Passw0rd!', aadharNo: AADHAAR, bloodGroup: 'O+' });
  assert.ok(res.statusCode < 300, res.body);
  const id = res.json().id;
  const user = await prisma.user.findUnique({ where: { id } });
  const worker = await prisma.worker.findFirst({ where: { linkedUserId: id } });
  for (const row of [user, worker]) {
    assert.ok(looksEncrypted(row.aadharNo) && !holds(row.aadharNo, AADHAAR), 'Aadhaar number is not stored as typed');
    assert.ok(looksEncrypted(row.bloodGroup), 'blood group is not stored as typed');
  }
  const shown = (await admin('GET', `/api/supervisors/${id}`)).json();
  assert.deepEqual([shown.aadharNo, shown.bloodGroup], [AADHAAR, 'O+']);

  // Changing it: stored encrypted again, and the audit log holds neither number.
  const upd = await admin('PATCH', `/api/supervisors/${id}`, { aadharNo: NEW_AADHAAR });
  assert.ok(upd.statusCode < 300, upd.body);
  assert.ok(looksEncrypted((await prisma.user.findUnique({ where: { id } })).aadharNo));
  assert.ok(looksEncrypted((await prisma.worker.findFirst({ where: { linkedUserId: id } })).aadharNo));
  assert.equal((await admin('GET', `/api/supervisors/${id}`)).json().aadharNo, NEW_AADHAAR);
  const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { orgId: A.orgId, entityId: id } }));
  assert.ok(audit.includes('aadharNo'), 'the change itself is recorded');
  assert.ok(!holds(audit, AADHAAR) && !holds(audit, NEW_AADHAAR), 'but not the numbers');
});

test('a supervisor stored before this change keeps working and is encrypted on the next save', { skip }, async () => {
  await prisma.user.update({ where: { id: A.ids.supUser }, data: { aadharNo: AADHAAR, bloodGroup: 'B+' } }); // as typed, like old rows
  const shown = (await admin('GET', `/api/supervisors/${A.ids.supUser}`)).json();
  assert.deepEqual([shown.aadharNo, shown.bloodGroup], [AADHAAR, 'B+']);
  const same = await admin('PATCH', `/api/supervisors/${A.ids.supUser}`, { aadharNo: AADHAAR, bloodGroup: 'B+', phone: '9000000001' });
  assert.ok(same.statusCode < 300, same.body);
  const user = await prisma.user.findUnique({ where: { id: A.ids.supUser } });
  assert.ok(looksEncrypted(user.aadharNo) && looksEncrypted(user.bloodGroup));
  const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { orgId: A.orgId, entityId: A.ids.supUser } }));
  assert.ok(!holds(audit, AADHAAR), 'an unchanged number is not logged either');
});

'use strict';

// Between midnight and 05:30 India time the UTC date is still yesterday. Supervisors
// must still be able to mark attendance and start a roster for today (India), and
// tomorrow must still be refused. Clock pinned to 02:30 IST on 4 Dec 2026; Prisma stubbed.

const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WORKER = '33333333-3333-4333-8333-333333333333';
const LOCATION = '44444444-4444-4444-8444-444444444444';

// Sign-in lookups answer; every other database call fails, so a request that gets
// past the date check ends in a 500, never in the "future date" 400.
const signIn = {
  user: { findUnique: async () => ({ id: USER, orgId: ORG, role: 'SUPERVISOR', isActive: true, name: 'S', email: 's@example.invalid', tokenInvalidBefore: null }) },
  organization: { findUnique: async () => ({ status: 'ACTIVE', dataResetInProgress: false, attendanceMode: 'semi' }) }
};
const failing = () => new Proxy(() => {}, { get: () => failing(), apply: () => Promise.reject(new Error('stub: no database')) });
const fakePrisma = new Proxy({}, { get: (_, model) => signIn[model] || failing() });
const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma, connectWithRetry: async () => {} };
require.cache[prismaPath] = stub;

const jwt = require('jsonwebtoken');
const Fastify = require('fastify');

let app;
let token;
before(async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-03T21:00:00Z') }); // 02:30 IST, 4 Dec
  token = jwt.sign({ userId: USER, orgId: ORG, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  app = Fastify({ logger: false });
  app.register(require('../src/routes/attendance'), { prefix: '/api' });
  app.register(require('../src/routes/duty-roster'), { prefix: '/api' });
  await app.ready();
});
after(async () => { await app.close(); mock.timers.reset(); });

const post = (url, payload) => app.inject({ method: 'POST', url, payload, headers: { authorization: `Bearer ${token}` } });
const markAttendance = (date) => post('/api/attendance/bulk', { date, shift: 'GENERAL', records: [{ workerId: WORKER, status: 'PRESENT' }] });
const startRoster = (date) => post('/api/duty-roster', { date, shift: 'GENERAL', locationId: LOCATION });
const isFutureRefusal = (res) => res.statusCode === 400 && /future dates/.test(res.json().error);

test('at 02:30 India time a supervisor can mark attendance for today', async () => {
  assert.equal(isFutureRefusal(await markAttendance('2026-12-04')), false);
  assert.equal(isFutureRefusal(await markAttendance('2026-12-05')), true, 'tomorrow is still refused');
});

test('at 02:30 India time a supervisor can start today\'s roster', async () => {
  assert.equal(isFutureRefusal(await startRoster('2026-12-04')), false);
  assert.equal(isFutureRefusal(await startRoster('2026-12-05')), true, 'tomorrow is still refused');
});

'use strict';

// Bug S15: year-long reports load hundreds of thousands of rows and build whole files in the one
// process every hospital shares; nothing limited how many ran at once, so one admin (or a script
// with one admin login) could stop every hospital. At most one runs per hospital and two in all;
// the rest get 503 with Retry-After, which the admin pages retry.

const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

test('one heavy report per hospital and two in all; a slot comes back when a report ends', async () => {
  const { createHeavyGate } = require('../src/lib/heavy-gate');
  const gate = createHeavyGate({ perHospital: 1, total: 2 });
  const app = require('fastify')({ logger: false });
  const gates = {};
  app.addHook('onRequest', async (req) => { req.user = { orgId: req.headers['x-org'] }; });
  app.get('/report', gate.routeOptions, async (req) => {
    if (req.headers['x-hold']) await new Promise((r) => { gates[req.headers['x-hold']] = r; });
    return { ok: true };
  });
  await app.ready();
  const get = (org, hold) => app.inject({ method: 'GET', url: '/report', headers: { 'x-org': org, ...(hold ? { 'x-hold': hold } : {}) } });
  const wait = () => new Promise((r) => setTimeout(r, 30));

  const a1 = get('A', 'a1'); await wait();
  const a2 = await get('A');
  assert.equal(a2.statusCode, 503, 'a second report of the same hospital waits');
  assert.equal(a2.headers['retry-after'], '3');
  const b1 = get('B', 'b1'); await wait();
  assert.equal((await get('C')).statusCode, 503, 'two running in all: a third hospital waits');
  gates.a1(); assert.equal((await a1).statusCode, 200);
  assert.equal((await get('C')).statusCode, 200, 'the slot came back');
  gates.b1(); assert.equal((await b1).statusCode, 200);
  assert.equal((await get('A')).statusCode, 200);
  await app.close();
});

test('every heavy report route carries the gate', async () => {
  const { heavyGate } = require('../src/lib/heavy-gate');
  const heavy = ['/api/analytics/report', '/api/attendance/report', '/api/attendance/report/csv', '/api/attendance/report/pdf',
    '/api/nabh/preview', '/api/nabh/report/pdf', '/api/reports/full', '/api/employee360/:id/report.pdf'];
  const seen = {};
  const app = require('fastify')({ logger: false });
  app.addHook('onRoute', (r) => {
    if (r.method !== 'GET') return;
    const pre = [].concat(r.preHandler || []);
    // Analytics and the NABH preview queue only for periods over a month (H40 L4, owner-planned).
    const gate = ['/api/analytics/report', '/api/nabh/preview'].includes(r.url) ? heavyGate.enterIfLong : heavyGate.enter;
    seen[r.url] = pre.includes(gate) && [].concat(r.onResponse || []).includes(heavyGate.leave);
  });
  for (const f of ['analytics', 'attendance', 'nabh', 'reports', 'employee360']) app.register(require(`../src/routes/${f}`), { prefix: '/api' });
  await app.ready();
  for (const url of heavy) assert.equal(seen[url], true, `${url} is gated`);
  assert.equal(seen['/api/attendance/report/individual'], false, 'one worker\'s report is not gated');
  await app.close();
});

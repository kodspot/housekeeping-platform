'use strict';

// Master plan M23. A visitor's complaint or a nurse's report from the room QR, sent again after its
// answer was lost (weak signal, or the nursing offline list resending it), made a second ticket and
// a second round of alerts. The page now gives each complaint/report one clientRef; the server
// keeps one ticket per (hospital, clientRef) and answers a repeat with the ticket already saved.
//
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma;
let app;
let orgA, orgB, roomA, roomA2, roomB;

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8);
  const mk = async (n) => {
    const org = await prisma.organization.create({ data: { name: `Ref Hospital ${n}`, slug: `m23${n}-${tag}`, enabledModules: ['hk', 'nursing'] } });
    await prisma.user.create({ data: { orgId: org.id, name: 'Admin', email: `adm-${n}-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } });
    await prisma.user.create({ data: { orgId: org.id, name: 'Sup', email: `sup-${n}-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
    return org;
  };
  orgA = await mk('a');
  orgB = await mk('b');
  roomA = await prisma.location.create({ data: { orgId: orgA.id, name: 'Ward 1', type: 'ROOM', qrCode: `M23A${tag.toUpperCase()}` } });
  roomA2 = await prisma.location.create({ data: { orgId: orgA.id, name: 'Ward 2', type: 'ROOM', qrCode: `M23C${tag.toUpperCase()}` } });
  roomB = await prisma.location.create({ data: { orgId: orgB.id, name: 'Ward 1', type: 'ROOM', qrCode: `M23B${tag.toUpperCase()}` } });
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

const ref = () => 'r' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
// Each test from its own address: the complaint form allows 5 sends per address and room.
const newIp = () => `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
const settle = () => new Promise((r) => setTimeout(r, 300)); // alerts are written after the answer

const FORMS = [
  ['/api/public/complaint', (room, clientRef) => ({ locationId: room.id, issueType: 'OTHER', description: 'Tap leaking', clientRef })],
  ['/api/public/nursing-complaint', (room, clientRef) => ({ locationId: room.id, issueType: 'SPILL', nurseName: 'Nurse Asha', clientRef })]
];

// The same fields as multipart, as scan.html sends them from the form.
function multipart(fields) {
  const boundary = '----m23' + crypto.randomUUID().replace(/-/g, '');
  const body = Object.entries(fields).filter(([, v]) => v != null)
    .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`;
  return { payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

for (const [url, body] of FORMS) {
  test(`${url}: sent twice with one clientRef makes one ticket and one round of alerts`, { skip }, async () => {
    const ip = newIp();
    const clientRef = ref();
    const first = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, clientRef) });
    assert.equal(first.statusCode, 200, first.body.slice(0, 160));
    const again = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, clientRef) });
    assert.equal(again.statusCode, 200, again.body.slice(0, 160));
    const id = first.json().ticket.id;
    assert.equal(again.json().ticket.id, id, 'the repeat is answered with the ticket already saved');
    assert.deepEqual(Object.keys(again.json().ticket).sort(), Object.keys(first.json().ticket).sort(), 'same answer shape');
    assert.equal(again.json().success, true);
    await settle();
    assert.equal(await prisma.ticket.count({ where: { orgId: orgA.id, clientRef } }), 1);
    // Alerts are written after the answer: wait until they are there (a busy PC took over 300 ms once), then check.
    for (let t = 0; t < 50 && await prisma.notification.count({ where: { orgId: orgA.id, entityId: id } }) < 2; t++) await new Promise((r) => setTimeout(r, 100));
    await settle(); // and no third alert comes later
    assert.equal(await prisma.notification.count({ where: { orgId: orgA.id, entityId: id } }), 2, 'admin + supervisor alerted once');
    assert.equal(await prisma.auditLog.count({ where: { orgId: orgA.id, entityId: id } }), 1);
  });

  test(`${url}: multipart (the form) with one clientRef sent twice makes one ticket`, { skip }, async () => {
    const ip = newIp();
    const clientRef = ref();
    const first = await app.inject({ method: 'POST', url, remoteAddress: ip, ...multipart(body(roomA, clientRef)) });
    assert.equal(first.statusCode, 200, first.body.slice(0, 160));
    const again = await app.inject({ method: 'POST', url, remoteAddress: ip, ...multipart(body(roomA, clientRef)) });
    assert.equal(again.statusCode, 200, again.body.slice(0, 160));
    assert.equal(again.json().ticket.id, first.json().ticket.id);
    assert.equal(await prisma.ticket.count({ where: { orgId: orgA.id, clientRef } }), 1);
  });

  test(`${url}: two copies arriving at the same moment still make one ticket`, { skip }, async () => {
    const ip = newIp();
    const clientRef = ref();
    const [a, b] = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, clientRef) })));
    assert.equal(a.statusCode, 200, a.body.slice(0, 160));
    assert.equal(b.statusCode, 200, b.body.slice(0, 160));
    assert.equal(a.json().ticket.id, b.json().ticket.id);
    assert.equal(await prisma.ticket.count({ where: { orgId: orgA.id, clientRef } }), 1);
  });

  test(`${url}: another hospital's clientRef never answers with that hospital's ticket`, { skip }, async () => {
    const ip = newIp();
    const clientRef = ref();
    const inA = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, clientRef) });
    const inB = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomB, clientRef) });
    assert.equal(inB.statusCode, 200, inB.body.slice(0, 160));
    assert.notEqual(inB.json().ticket.id, inA.json().ticket.id);
    const t = await prisma.ticket.findUnique({ where: { id: inB.json().ticket.id } });
    assert.equal(t.orgId, orgB.id, 'its own ticket in its own hospital');
  });

  test(`${url}: a clientRef already used for another room is refused, the saved ticket not shown`, { skip }, async () => {
    const ip = newIp();
    const clientRef = ref();
    const first = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, clientRef) });
    const other = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA2, clientRef) });
    assert.equal(other.statusCode, 400);
    assert.ok(!other.body.includes(first.json().ticket.id));
  });

  test(`${url}: a malformed clientRef is refused; none (older pages) keeps two sends as two tickets`, { skip }, async () => {
    const ip = newIp();
    const bad = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, 'bad ref!') });
    assert.equal(bad.statusCode, 400);
    const one = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, undefined) });
    const two = await app.inject({ method: 'POST', url, remoteAddress: ip, payload: body(roomA, undefined) });
    assert.equal(one.statusCode, 200);
    assert.equal(two.statusCode, 200);
    assert.notEqual(one.json().ticket.id, two.json().ticket.id);
  });
}

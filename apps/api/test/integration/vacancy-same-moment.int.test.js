'use strict';

// Bug V1: two supervisors marking the same room empty at the same moment were both saved, so
// the room had two open vacancies. The route checked "already marked empty?", uploaded the
// photo, then saved, with nothing stopping a second mark between the check and the save.
// Also: the same offline mark (one clientRef) arriving twice at once is saved once, and the
// copy that loses gets the saved row with 200, as a mark sent again does (the phone deletes
// its copy on 2xx and shows "not saved" on 409).
//
// Needs a disposable, migrated PostgreSQL database:
//   INTEGRATION_DATABASE_URL=postgresql://... npm test
// Skipped otherwise. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';

let prisma, app, fakeS3, photo, orgId, tokens;

function form(fields) {
  const boundary = `----v1${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), photo, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const mark = (token, fields) => {
  const f = form(fields);
  return app.inject({ method: 'POST', url: '/api/room-vacancies', payload: f.payload, headers: { ...f.headers, authorization: `Bearer ${token}` } });
};
// A patient room with a daily cleaning schedule, so it can be marked empty.
async function freshRoom(name) {
  const room = await prisma.location.create({ data: { orgId, name, type: 'ROOM', qrCode: `V1${crypto.randomUUID().slice(0, 8).toUpperCase()}` } });
  await prisma.cleaningSchedule.create({ data: { orgId, locationId: room.id, frequency: 'ONCE_DAILY', shifts: ['MORNING'] } });
  return room;
}

before(async () => {
  if (skip) return;
  fakeS3 = require('../../../../e2e/fake-s3').createFakeS3().listen(0, '127.0.0.1');
  await require('node:events').once(fakeS3, 'listening');
  photo = await require('sharp')({ create: { width: 8, height: 8, channels: 3, background: '#777777' } }).jpeg().toBuffer();
  Object.assign(process.env, {
    S3_ENDPOINT: `http://127.0.0.1:${fakeS3.address().port}`, S3_REGION: 'ap-south-1',
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  const tag = crypto.randomUUID().slice(0, 8).toLowerCase();
  const org = await prisma.organization.create({ data: { name: 'Same Moment Vacancy Hospital', slug: `v1-${tag}`, enabledModules: ['hk'] } });
  orgId = org.id;
  await prisma.orgSetting.create({ data: { orgId, key: 'cleaning.vacantRooms', value: true } });
  const jwt = require('jsonwebtoken');
  tokens = [];
  for (const n of ['a', 'b']) {
    const sup = await prisma.user.create({ data: { orgId, name: `Sup ${n}`, email: `v1-${n}-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } });
    tokens.push(jwt.sign({ userId: sup.id, orgId, role: 'SUPERVISOR' }, process.env.JWT_SECRET, { expiresIn: '1h' }));
  }
  app = require('fastify')({ logger: false });
  await require('../../src/plugins/security').registerSecurityPlugins(app);
  await require('../../src/plugins/content').registerContentPlugins(app);
  require('../../src/errors').registerErrorHandlers(app);
  require('../../src/routes/register').registerRoutes(app);
  await app.ready();
});

after(async () => {
  if (skip) return;
  await app.close();
  await prisma.$disconnect();
  fakeS3.close();
});

test('two supervisors marking the same room empty at the same moment: one vacancy, one "already marked empty"', { skip }, async () => {
  for (let i = 0; i < 20; i++) {
    const room = await freshRoom(`Room ${i}`);
    const answers = await Promise.all(tokens.map((t) => mark(t, { locationId: room.id })));
    const codes = answers.map((r) => r.statusCode).sort();
    const open = await prisma.roomVacancy.count({ where: { orgId, locationId: room.id, occupiedAt: null, rejectedAt: null } });
    assert.equal(open, 1, `try ${i}: one open vacancy (answers ${codes.join(', ')})`);
    assert.deepEqual(codes, [201, 409], `try ${i}`);
    assert.equal(answers.find((r) => r.statusCode === 409).json().code, 'ALREADY_VACANT');
  }
});

test('the same mark sent twice at the same moment: saved once, the other copy gets the saved row', { skip }, async () => {
  for (let i = 0; i < 20; i++) {
    const room = await freshRoom(`Ref room ${i}`);
    const clientRef = `v1-${crypto.randomUUID().slice(0, 12)}`;
    const send = () => mark(tokens[0], { locationId: room.id, clientRef });
    // The second copy starts 0 to 19 ms after the first, to meet it at every step of its save.
    const answers = await Promise.all([send(), new Promise((r) => setTimeout(r, i)).then(send)]);
    const codes = answers.map((r) => r.statusCode).sort();
    assert.deepEqual(codes, [200, 201], `try ${i}: ${answers.map((r) => r.body).join(' | ')}`);
    assert.equal(answers[0].json().vacancy.id, answers[1].json().vacancy.id, `try ${i}: the same row`);
    assert.equal(await prisma.roomVacancy.count({ where: { orgId, locationId: room.id } }), 1, `try ${i}: one row`);
  }
});

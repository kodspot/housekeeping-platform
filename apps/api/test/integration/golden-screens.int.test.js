'use strict';

// Saved answers ("golden") for the main screens. One made-up hospital with a fixed
// history (1-17 September 2026) and a fixed clock (17 Sep 2026, 12:00 India time), so
// every screen gives the same answer on every run. A change that alters any screen's
// answer fails here; if the change is intended, save the new answers and say so in the PR:
//   UPDATE_GOLDEN=1 INTEGRATION_DATABASE_URL=... npm test -- test/integration/golden-screens.int.test.js
//
// Ids, creation times and other per-run values are replaced by stable labels.
// Needs a disposable, migrated PostgreSQL database. Never point this at production.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DB_URL = process.env.INTEGRATION_DATABASE_URL;
const skip = !DB_URL && 'INTEGRATION_DATABASE_URL not set';
const GOLDEN_DIR = path.join(__dirname, '..', 'golden');

// Fixed clock: `new Date()` and `Date.now()` return 17 Sep 2026 12:00 IST (a Thursday).
const FIXED_NOW = Date.parse('2026-09-17T06:30:00.000Z');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
  static now() { return FIXED_NOW; }
}

const SCREENS = [
  ['dashboard', '/api/analytics/dashboard'],
  ['overdue-today', '/api/analytics/overdue'],
  ['overdue-yesterday', '/api/analytics/overdue?date=2026-09-16'],
  ['room-status', '/api/analytics/room-status?date=2026-09-16'],
  ['room-heatmap', '/api/analytics/room-heatmap?from=2026-09-01&to=2026-09-16'],
  ['analytics-report', '/api/analytics/report?from=2026-09-01&to=2026-09-16'],
  ['cleaning-trend', '/api/analytics/cleaning-trend?days=14'],
  ['problem-locations', '/api/analytics/problem-locations?days=14'],
  ['worker-performance', '/api/analytics/worker-performance?days=14'],
  ['attendance-day', '/api/attendance?date=2026-09-16'],
  ['attendance-today', '/api/attendance/today'],
  ['attendance-report', '/api/attendance/report?from=2026-09-01&to=2026-09-16'],
  ['attendance-report-csv', '/api/attendance/report/csv?from=2026-09-01&to=2026-09-16'],
  ['nabh-preview', '/api/nabh/preview?from=2026-09-01&to=2026-09-16'],
  ['employee360', '/api/employee360/:worker1?from=2026-09-01&to=2026-09-16'],
  ['employee360-days', '/api/employee360/:worker1/days'],
  ['room-history', '/api/analytics/room/:room11/history?days=14']
];

// Numbers computed outside a JSON screen: the PDF report's data and the AI assistant's data.
const DATA = [
  ['pdf-report-data', () => require('../../src/routes/reports').gatherReportData(ids.org, new RealDate('2026-09-01T00:00:00+05:30'), new RealDate('2026-09-16T23:59:59.999+05:30'))],
  ['ai-dashboard', () => require('../../src/routes/ai').dataForTests.fetchDashboardData(ids.org)],
  ['ai-overdue', () => require('../../src/routes/ai').dataForTests.fetchOverdueData(ids.org)],
  // No ORDER BY in the query, so rows come in database order (bug R12): sorted by name here.
  ['ai-room-status', async () => (await require('../../src/routes/ai').dataForTests.fetchRoomStatusData(ids.org)).sort((x, y) => x.name.localeCompare(y.name))]
];

let prisma;
let app;
let token;
const labels = new Map(); // id -> stable label
const ids = {};
let runTag = 'no-tag-yet'; // the per-run part of slugs, emails and QR codes

function rng(seed) { // small deterministic generator (mulberry32)
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const ist = (day, hh, mm) => new RealDate(`2026-09-${String(day).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`);
const dateOnly = (day) => new RealDate(`2026-09-${String(day).padStart(2, '0')}T00:00:00Z`);
function label(name, row) { labels.set(row.id, `<${name}>`); ids[name] = row.id; return row; }

async function seed() {
  const rand = rng(20260917);
  const tag = require('crypto').randomUUID().slice(0, 8);
  runTag = tag;
  // Ids in a fixed order within a run, so ties sort the same way every time.
  let counter = 0;
  const nid = () => `${tag}-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
  const org = label('org', await prisma.organization.create({ data: { id: nid(), name: 'Golden Hospital', slug: `golden-${tag}`, weeklyOffDays: [0] } }));
  const orgId = org.id;
  const admin = label('admin', await prisma.user.create({ data: { id: nid(), orgId, name: 'Golden Admin', email: `golden-admin-${tag}@example.invalid`, passwordHash: 'x', role: 'ADMIN' } }));
  const sups = [];
  for (const n of [1, 2]) {
    const u = label(`supervisor${n}`, await prisma.user.create({ data: { id: nid(), orgId, name: `Supervisor ${n}`, email: `golden-sup${n}-${tag}@example.invalid`, passwordHash: 'x', role: 'SUPERVISOR' } }));
    label(`supervisorWorker${n}`, await prisma.worker.create({ data: { id: nid(), orgId, name: `Supervisor ${n}`, type: 'SUPERVISOR', linkedUserId: u.id } }));
    sups.push(u);
  }
  const workShift = label('workShift', await prisma.workShift.create({ data: { id: nid(), orgId, name: 'Day 9-5', startHour: 9, endHour: 17 } }));
  const workers = [];
  for (let n = 1; n <= 6; n++) {
    workers.push(label(`worker${n}`, await prisma.worker.create({
      data: { id: nid(), orgId, name: `Worker ${n}`, employeeId: `G-${n}`, workShiftId: workShift.id, isActive: n !== 6, dateOfJoin: dateOnly(1) }
    })));
  }
  for (const [shift, s, e] of [['MORNING', 6, 12], ['AFTERNOON', 12, 17], ['EVENING', 17, 21]]) {
    label(`round${shift}`, await prisma.shiftConfig.create({ data: { id: nid(), orgId, shift, startHour: s, endHour: e } }));
  }
  const block = label('block', await prisma.location.create({ data: { id: nid(), orgId, name: 'Main Block', type: 'BUILDING', qrCode: `GOLDEN${tag.toUpperCase()}B` } }));
  const rooms = [];
  for (const f of [1, 2]) {
    const floor = label(`floor${f}`, await prisma.location.create({ data: { id: nid(), orgId, name: `Floor ${f}`, type: 'FLOOR', parentId: block.id, qrCode: `GOLDEN${tag.toUpperCase()}F${f}` } }));
    for (const [i, type] of [[1, 'ROOM'], [2, 'ROOM'], [3, 'WASHROOM']]) {
      const room = label(`room${f}${i}`, await prisma.location.create({ data: { id: nid(), orgId, name: `Room ${f}0${i}`, type, parentId: floor.id, qrCode: `GOLDEN${tag.toUpperCase()}R${f}${i}` } }));
      const twice = type === 'WASHROOM';
      await prisma.cleaningSchedule.create({ data: { id: nid(), orgId, locationId: room.id, frequency: twice ? 'TWICE_DAILY' : 'ONCE_DAILY', shifts: twice ? ['MORNING', 'EVENING'] : ['MORNING'] } });
      rooms.push({ room, shifts: twice ? ['MORNING', 'EVENING'] : ['MORNING'], floor });
    }
  }
  await prisma.holiday.create({ data: { id: nid(), orgId, date: dateOnly(5), name: 'Golden Holiday' } });

  let n = 0;
  for (let day = 1; day <= 17; day++) {
    for (const { room, shifts } of rooms) {
      for (const shift of shifts) {
        if (day === 17 && shift === 'EVENING') continue; // still ahead at 12:00
        if (rand() < 0.15) continue; // missed round
        const late = rand() < 0.1;
        const [h, m] = shift === 'MORNING' ? [late ? 12 : 7 + Math.floor(rand() * 4), Math.floor(rand() * 60)] : [late ? 21 : 17 + Math.floor(rand() * 3), Math.floor(rand() * 60)];
        if (day === 17 && h >= 12) continue;
        const crew = workers.slice(0, 5).filter(() => rand() < 0.4);
        if (!crew.length) crew.push(workers[n % 5]);
        n++;
        label(`record${n}`, await prisma.cleaningRecord.create({
          data: {
            orgId, locationId: room.id, supervisorId: sups[n % 2].id, shift, cleanedAt: ist(day, h, m), createdAt: ist(day, h, m), updatedAt: ist(day, h, m), isLate: late,
            lateReason: late ? 'Delayed by patient movement' : null, status: rand() < 0.05 ? 'FLAGGED' : 'SUBMITTED',
            workers: { connect: crew.map((w) => ({ id: w.id })) },
            images: { create: [{ id: nid(), imageUrl: `/images/uploads/${orgId}/golden-${n}.webp`, createdAt: ist(day, h, m) }] }
          }
        }));
      }
    }
    if (day < 17 && new RealDate(dateOnly(day)).getUTCDay() !== 0 && day !== 5) {
      for (const w of workers.slice(0, 5)) {
        const r = rand();
        const status = r < 0.8 ? 'PRESENT' : r < 0.9 ? 'HALF_DAY' : 'ABSENT';
        await prisma.attendance.create({ data: { id: nid(), orgId, workerId: w.id, markedById: sups[0].id, date: dateOnly(day), shift: 'GENERAL', status, createdAt: ist(day, 18, 0), updatedAt: ist(day, 18, 0) } });
      }
    }
  }
  const statuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
  for (let t = 1; t <= 10; t++) {
    const status = statuses[t % 4];
    const createdAt = ist(1 + t, 10, 0);
    label(`ticket${t}`, await prisma.ticket.create({
      data: {
        orgId, locationId: rooms[t % rooms.length].room.id, title: `Golden ticket ${t}`, status, priority: t % 3 ? 'NORMAL' : 'HIGH',
        createdAt, updatedAt: createdAt, assignedToId: status === 'OPEN' ? null : sups[t % 2].id,
        resolvedAt: status === 'RESOLVED' || status === 'CLOSED' ? ist(1 + t, 15, 0) : null
      }
    }));
  }
  const jwt = require('jsonwebtoken');
  token = jwt.sign({ userId: admin.id, orgId, role: 'ADMIN' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

// Lists the server sorts by one number only: equal entries come back in database order
// (bug R12). Ties are ordered by name here, so only real changes fail.
const TIE_ORDER = {
  'analytics-report': (body) => {
    body.locationBreakdown.sort((a, b) => ((a.completionRate ?? 999) - (b.completionRate ?? 999)) || a.name.localeCompare(b.name));
    return body;
  },
  'nabh-preview': (body) => {
    body.types.sort((a, b) => (b.required - a.required) || a.type.localeCompare(b.type));
    return body;
  }
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const VOLATILE_KEYS = new Set(['createdAt', 'updatedAt', 'generatedAt', 'requestId', 'qrCode', 'slug']);
function normalize(value) {
  if (typeof value === 'string') return value.replace(UUID, (id) => labels.get(id) || '<uuid>').split(runTag).join('<tag>').split(runTag.toUpperCase()).join('<TAG>');
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    // Keys sorted: key order carries no meaning (some answers are built from unordered groups).
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, VOLATILE_KEYS.has(k) ? '<volatile>' : normalize(value[k])]));
  }
  return value;
}

before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    DATABASE_URL: DB_URL, JWT_SECRET: 'integration-test-only', COOKIE_SECRET: 'integration-test-only', ADMIN_KEY: 'integration-test-only',
    R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x', RATE_LIMIT_MAX: '100000', ADMIN_RATE_LIMIT_MAX: '100000'
  });
  ({ prisma } = require('../../src/lib/prisma'));
  await seed();
  global.Date = FixedDate; // the app sees the fixed clock from here on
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

function compareWithSaved(name, actual, ext) {
  const file = path.join(GOLDEN_DIR, `${name}.${ext}`);
  if (process.env.UPDATE_GOLDEN === '1') { fs.mkdirSync(GOLDEN_DIR, { recursive: true }); fs.writeFileSync(file, actual); }
  assert.ok(fs.existsSync(file), `no saved answer for ${name}: run with UPDATE_GOLDEN=1 once`);
  assert.equal(actual, fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), `${name} answer changed. If intended, run with UPDATE_GOLDEN=1 and say so in the PR.`);
}

for (const [name, load] of DATA) {
  test(`numbers unchanged: ${name}`, { skip }, async () => {
    // JSON round trip first: dates become text, as they would in an API answer.
    const data = JSON.parse(JSON.stringify(await load()));
    compareWithSaved(name, JSON.stringify(normalize(data), null, 2) + '\n', 'json');
  });
}

for (const [name, url] of SCREENS) {
  test(`screen answer unchanged: ${name}`, { skip }, async () => {
    const res = await app.inject({ method: 'GET', url: url.replace(/:([a-zA-Z0-9]+)/g, (m, k) => ids[k] || m), headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200, `${name}: ${res.body.slice(0, 200)}`);
    const isJson = String(res.headers['content-type']).includes('json');
    const body = isJson ? (TIE_ORDER[name] ? TIE_ORDER[name](res.json()) : res.json()) : null;
    const actual = isJson ? JSON.stringify(normalize(body), null, 2) + '\n' : normalize(res.body).replace(/\r\n/g, '\n');
    const file = path.join(GOLDEN_DIR, `${name}.${isJson ? 'json' : 'txt'}`);
    if (process.env.UPDATE_GOLDEN === '1') { fs.mkdirSync(GOLDEN_DIR, { recursive: true }); fs.writeFileSync(file, actual); }
    assert.ok(fs.existsSync(file), `no saved answer for ${name}: run with UPDATE_GOLDEN=1 once`);
    assert.equal(actual, fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), `${name} answer changed. If intended, run with UPDATE_GOLDEN=1 and say so in the PR.`);
  });
}

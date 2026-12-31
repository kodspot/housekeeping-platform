'use strict';

// Upgrade rehearsal: run before every production release.
//
//   node e2e/upgrade-rehearsal.js            (compares origin/main, what production runs, with this checkout)
//   node e2e/upgrade-rehearsal.js <git ref>  (another "old" version)
//
// It answers: "can this version replace the one in production without disturbing a hospital
// that is already working?" On this PC only, with a throwaway database and photo bucket:
//   1. the OLD version's code builds its own database and two demo hospitals with two weeks
//      of history, then starts a working day (punch-ins, a cleaning, a ticket picked up);
//   2. the same database is upgraded: this checkout's migrations, then this checkout's app;
//   3. the same logins carry on with the day (the photo opens, the duplicate is refused, the
//      ticket is resolved, workers are punched out);
//   4. a phone still showing the OLD cleaning page submits a room to the NEW server;
//   5. about 60 screen answers taken before and after the upgrade are compared: every
//      difference is listed and must be one the release intends;
//   6. every screen is opened on the upgraded data (tests/pages-open.spec.js);
//   7. the OLD version is started again on the upgraded database (a roll-back): it must still
//      answer every screen and see the work done on the new version;
//   8. the paid days of every person in the last three complete months are the same before and after.
// Speed of each screen answer is compared too (DEMO_DAYS=45 gives more history).
// Exit code 1 when a step fails or a screen that answered before no longer does. Results:
// e2e/.upgrade-rehearsal/ (changed.json lists the differences).
//
// It never touches the dev or production servers. The old version is checked out into a
// temporary folder beside the system temp files and removed at the end.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, execFileSync, execSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const E2E = __dirname;
const NEW = path.join(REPO, 'apps', 'api');
const OUT = path.join(E2E, '.upgrade-rehearsal'); // not test-results: the page check empties that folder when it starts
const OLD_REF = process.argv[2] || 'origin/main';
const OLD_TREE = path.join(os.tmpdir(), 'hk-upgrade-rehearsal-old');
const OLD = path.join(OLD_TREE, 'apps', 'api');
const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// The old version's code in its own folder, with its own packages.
function checkOutOldVersion() {
  try { git('worktree', 'remove', '--force', OLD_TREE); } catch { /* none yet */ }
  fs.rmSync(OLD_TREE, { recursive: true, force: true });
  git('worktree', 'add', '--detach', OLD_TREE, OLD_REF);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execSync(`${npm} ci --no-audit --no-fund`, { cwd: OLD, stdio: 'ignore', shell: true });
  // Two stand-ins the production version of 20 Oct 2026 needs to run on a PC; later versions
  // have both and are used as they are.
  const r2 = path.join(OLD, 'src', 'lib', 'r2.js');
  const src = fs.readFileSync(r2, 'utf8');
  if (!src.includes('S3_ENDPOINT')) { // the photo bucket's address was not yet a setting
    fs.writeFileSync(r2, src.replace("region: 'auto',", "region: process.env.S3_REGION || 'auto',")
      .replace('endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`', 'endpoint: process.env.S3_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`'));
  }
  const seed = path.join(OLD, 'scripts', 'seed-demo.js'); // the demo-data script came later; it drives the old app's own API
  if (!fs.existsSync(seed)) fs.copyFileSync(path.join(NEW, 'scripts', 'seed-demo.js'), seed);
  return git('rev-parse', '--short', OLD_REF);
}
const EmbeddedPostgres = require(require.resolve('embedded-postgres', { paths: [E2E] })).default;
const { createFakeS3 } = require(path.join(E2E, 'fake-s3.js'));

const PG = 25452, APP = 23200, S3 = 9191;
const DB = `postgresql://e2e:e2e@127.0.0.1:${PG}/rehearsal`;
const PASSWORD = 'Test-pass-1234';
const env = {
  ...process.env, NODE_ENV: 'test', TZ: 'Asia/Kolkata', PORT: String(APP), APP_URL: `http://127.0.0.1:${APP}`, DATABASE_URL: DB,
  JWT_SECRET: 'rehearsal-jwt-secret-rehearsal-jwt-0', COOKIE_SECRET: 'rehearsal-cookie-secret-rehearsal-0', ADMIN_KEY: 'rehearsal-admin-key',
  ADMIN_RATE_LIMIT_MAX: '100000', RATE_LIMIT_MAX: '100000', RATE_LIMIT_WINDOW: '60000',
  R2_ACCOUNT_ID: 'e2e', R2_ACCESS_KEY_ID: 'e2e', R2_SECRET_ACCESS_KEY: 'e2e', R2_BUCKET_NAME: 'e2e-bucket',
  S3_ENDPOINT: `http://127.0.0.1:${S3}`, S3_REGION: 'ap-south-1', VERTEX_AI_ENABLED: 'false',
  SES_SMTP_HOST: '', SES_SMTP_USER: '', SES_SMTP_PASS: '', SLACK_WEBHOOK_URL: '', DEMO_PASSWORD: PASSWORD, DEMO_DAYS: process.env.DEMO_DAYS || '14'
};
const BASE = `http://127.0.0.1:${APP}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[rehearsal]', ...a);

let signIns = 0; // each sign-in from its own address, as real phones (10 per address in 15 minutes)
async function api(method, p, token, body) {
  const res = await fetch(BASE + '/api' + p, { method, headers: { ...(p === '/auth/login' ? { 'x-forwarded-for': `10.98.0.${++signIns}` } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) };
}
function prisma(dir, ...args) {
  execFileSync(process.execPath, [path.join(dir, 'node_modules', 'prisma', 'build', 'index.js'), ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
}
async function startApp(dir, name) {
  const logFile = fs.openSync(path.join(OUT, `app-${name}.log`), 'w');
  const child = spawn(process.execPath, ['index.js'], { cwd: dir, env, stdio: ['ignore', logFile, logFile] });
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    if (child.exitCode != null) throw new Error(`${name} app exited (see app-${name}.log)`);
    try { if ((await fetch(BASE + '/health')).ok) { log(`${name} app is up`); return child; } } catch { /* not yet */ }
  }
  throw new Error(`${name} app did not start`);
}
async function stopApp(child) { child.kill(); for (let i = 0; i < 30 && child.exitCode == null; i++) await sleep(500); await sleep(1500); }

const day = (ago) => new Date(Date.now() + 5.5 * 3600e3 - ago * 86400e3).toISOString().slice(0, 10);
const Y = day(1), F = day(12);
const SCREENS = [
  '/analytics/dashboard', `/analytics/overdue?date=${Y}`, `/analytics/room-status?date=${Y}`, `/analytics/report?from=${F}&to=${Y}`,
  `/analytics/room-heatmap?from=${F}&to=${Y}`, '/analytics/cleaning-trend?days=14', '/analytics/problem-locations?days=14',
  '/analytics/worker-performance?days=14', `/attendance?date=${Y}`, '/attendance/today', `/attendance/report?from=${F}&to=${Y}`,
  `/attendance/report/csv?from=${F}&to=${Y}`, '/cleaning-records?limit=100', `/cleaning-records?from=${F}&to=${Y}&limit=100`, '/tickets',
  '/workers', '/supervisors', '/locations', '/locations/tree', '/work-shifts', '/holidays', '/duty-roster?date=' + Y, '/notifications',
  `/nabh/preview?from=${F}&to=${Y}`, '/audit-logs?limit=30', '/leave/policies', '/shift-config'
];
const timings = {}; // label -> screen -> milliseconds
async function capture(label) {
  const out = {};
  for (const [who, email] of [['city', 'admin.city@example.com'], ['care', 'admin.care@example.com'], ['night', 'admin.night@example.com'], ['big', 'admin.big@example.com']]) {
    const login = await api('POST', '/auth/login', null, { email, password: PASSWORD });
    if (login.status !== 200) throw new Error(`${label}: sign-in ${email} -> ${login.status} ${login.text.slice(0, 200)}`);
    const token = login.json().token;
    for (const s of SCREENS) {
      const t0 = Date.now();
      const r = await api('GET', s, token);
      timings[label] = timings[label] || {};
      timings[label][`${who} GET ${s}`] = Date.now() - t0;
      let body = r.text;
      try { body = JSON.parse(r.text); } catch { /* text (CSV) */ }
      out[`${who} GET ${s}`] = { status: r.status, body };
    }
    // One room's history and one worker's page, by the first of each.
    const locs = out[`${who} GET /locations`].body; const room = (locs.locations || locs).find((l) => l.type === 'ROOM');
    const ws = out[`${who} GET /workers`].body; const worker = (ws.workers || ws)[0];
    for (const s of [`/analytics/room/${room.id}/history?days=14`, `/employee360/${worker.id}?from=${F}&to=${Y}`, `/workers/${worker.id}/stats`]) {
      const r = await api('GET', s, token);
      out[`${who} GET ${s.replace(room.id, ':room').replace(worker.id, ':worker')}`] = { status: r.status, body: JSON.parse(r.text) };
    }
  }
  fs.writeFileSync(path.join(OUT, `${label}.json`), JSON.stringify(out, null, 1));
  return out;
}
// Paths whose values differ between two captures.
function diff(a, b, at, acc) {
  if (acc.length > 400) return acc;
  if (JSON.stringify(a) === JSON.stringify(b)) return acc;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], `${at}.${k}`, acc);
  } else acc.push(`${at}: ${JSON.stringify(a)?.slice(0, 70)} -> ${JSON.stringify(b)?.slice(0, 70)}`);
  return acc;
}

// ── A working day that is half done when the upgrade happens (Demo City Hospital) ──
const problems = [];
const check = (what, okay, detail) => { log(`   ${okay ? 'ok ' : 'FAIL'} ${what}${okay ? '' : ' -> ' + detail}`); if (!okay) problems.push(what + ': ' + detail); };
const sharp = require(require.resolve('sharp', { paths: [NEW] }));
const today = day(0);
async function jpeg(label) {
  return new Blob([await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#2a7f62' } }).jpeg().toBuffer()], { type: 'image/jpeg' });
}
async function sendForm(p, token, fields, photo) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  if (photo) fd.append('image', await jpeg(p), 'photo.jpg');
  const res = await fetch(BASE + '/api' + p, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: fd });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) };
}
const dayState = {};
async function morningOnOldVersion() {
  const d = dayState;
  d.admin = (await api('POST', '/auth/login', null, { email: 'admin.city@example.com', password: PASSWORD })).json().token;
  const supLogin = (await api('POST', '/auth/login', null, { email: 'supervisor1.city@example.com', password: PASSWORD })).json();
  d.sup = supLogin.token; d.supUser = supLogin.user;
  const ws = (await api('GET', '/workers', d.admin)).json(); d.workers = (ws.workers || ws).filter((w) => w.isActive !== false && (!w.type || w.type === 'WORKER')).slice(0, 3);
  const ls = (await api('GET', '/locations', d.admin)).json(); d.rooms = (ls.locations || ls).filter((l) => l.type === 'ROOM' && l.isActive !== false).slice(0, 3);
  const ids = d.workers.map((w) => w.id);
  let r = await api('POST', '/attendance/bulk', d.sup, { date: today, shift: 'GENERAL', records: ids.map((workerId) => ({ workerId, status: 'PRESENT' })) });
  // Before 05:30 India time the production version takes today's India date for a future date
  // (it compares with the UTC date; fixed on dev). That is the old version's own bug, not an upgrade problem.
  d.marked = r.status < 300;
  if (!d.marked && /future dates/.test(r.text)) log('   note: the OLD version refuses attendance for today before 05:30 India time (known, fixed on dev)');
  else check('old version: supervisor marks 3 workers present', d.marked, r.status + ' ' + r.text.slice(0, 150));
  r = await api('POST', '/time-punch/bulk', d.sup, { date: today, shift: 'GENERAL', punchType: 'IN', workerIds: ids, punchTime: new Date(`${today}T00:05:00+05:30`).toISOString() });
  check('old version: punches them in', r.status < 300, r.status + ' ' + r.text.slice(0, 150));
  r = await sendForm('/cleaning-records', d.sup, { locationId: d.rooms[0].id, shift: 'GENERAL', workerIds: [ids[0]] }, true);
  check('old version: cleans room 1 with a photo', r.status < 300, r.status + ' ' + r.text.slice(0, 150));
  d.photoUrl = r.status < 300 ? r.json().images[0].imageUrl : null;
  r = await api('POST', '/tickets', d.admin, { locationId: d.rooms[0].id, title: 'Rehearsal: spill near bed 4', priority: 'HIGH' });
  check('old version: admin raises a ticket', r.status < 300, r.status + ' ' + r.text.slice(0, 150));
  d.ticket = r.status < 300 ? r.json().id : null;
  r = await api('POST', `/tickets/${d.ticket}/pickup`, d.sup, {});
  check('old version: supervisor picks the ticket up', r.status < 300, r.status + ' ' + r.text.slice(0, 150));
}
async function afternoonOnNewVersion() {
  const d = dayState; const ids = d.workers.map((w) => w.id);
  let r = await api('GET', '/attendance/today', d.sup);
  check('new version: the supervisor is still signed in (same login from before the upgrade)', r.status === 200, r.status + ' ' + r.text.slice(0, 120));
  if (d.marked) check('new version: this morning\'s 3 present workers are there', r.status === 200 && r.json().present === 3, r.text.slice(0, 120));
  else {
    r = await api('POST', '/attendance/bulk', d.sup, { date: today, shift: 'GENERAL', records: ids.map((workerId) => ({ workerId, status: 'PRESENT' })) });
    check('new version: accepts today\'s attendance that the old version refused before 05:30', r.status < 300, r.status + ' ' + r.text.slice(0, 150));
  }
  const img = await fetch(`${BASE}/api${d.photoUrl}?token=${d.sup}`);
  check('new version: this morning\'s photo opens', img.status === 200 && /image/.test(img.headers.get('content-type') || ''), String(img.status));
  r = await sendForm('/cleaning-records', d.sup, { locationId: d.rooms[0].id, shift: 'GENERAL', workerIds: [ids[0]] }, true);
  check('new version: the room cleaned this morning cannot be submitted again', r.status === 409, r.status + ' ' + r.text.slice(0, 120));
  r = await sendForm('/cleaning-records', d.sup, { locationId: d.rooms[1].id, shift: 'GENERAL', workerIds: [ids[1]] }, true);
  check('new version: cleans room 2 with a photo', r.status < 300, r.status + ' ' + r.text.slice(0, 150));
  r = await sendForm(`/tickets/${d.ticket}/resolve`, d.sup, { note: 'Cleaned and dried' }, true);
  check('new version: resolves the ticket picked up this morning, with a photo', r.status < 300 && r.json().status === 'RESOLVED', r.status + ' ' + r.text.slice(0, 150));
  // Clocked out at this moment: a clock time in the future (23:50, as this step sent) is refused
  // since the attendance plan of 2026-12-30 (clock times must be real).
  r = await api('POST', '/time-punch/bulk', d.sup, { date: today, shift: 'GENERAL', punchType: 'OUT', workerIds: ids });
  check('new version: punches out the workers punched in this morning', r.status < 300 && r.json().punchCount === 3, r.status + ' ' + r.text.slice(0, 150));
  r = await api('GET', '/analytics/dashboard', d.admin);
  check('new version: the dashboard counts both of today\'s cleanings', r.status === 200 && r.json().todayRecords === 2, r.text.slice(0, 100));
  r = await api('GET', '/attendance/today', d.admin);
  check('new version: the day still shows 3 present', r.status === 200 && r.json().present === 3, r.text.slice(0, 120));
}

// ── The hospital set up like the live one (mode Advanced; Demo Big Hospital): supervisors mark
// workers with photos, each photo has always left a clock-in nobody sees, nobody clocks out. The
// morning is half done on the old version, goes on after the upgrade, and again after going back.
let sql; // set in main: runs one query on the rehearsal database
const PAST = { // every saved row of the days before today, with the columns the old version knows
  attendance: `SELECT count(*) n, md5(string_agg(a.id||a.status||coalesce("halfDayType",'')||coalesce(note,'')||coalesce(source,'')||coalesce("firstIn"::text,'-')||coalesce("lastOut"::text,'-')||coalesce("totalWorkMins"::text,'-')||coalesce("overtimeMins"::text,'-')||coalesce("lateByMins"::text,'-')||coalesce("photoUrl",'')||"updatedAt"::text, '' ORDER BY a.id)) h FROM "Attendance" a WHERE date < '${day(0)}'`,
  clockTimes: `SELECT count(*) n, md5(string_agg(id||"punchType"||"punchTime"::text, '' ORDER BY id)) h FROM "TimePunch" WHERE date < '${day(0)}'`,
  cleanings: `SELECT count(*) n, md5(string_agg(id||shift||"cleanedAt"::text||"isLate"::text, '' ORDER BY id)) h FROM "CleaningRecord" WHERE "cleanedAt" < '${day(1)}T18:30:00Z'`,
  photos: `SELECT count(*) n, md5(string_agg(id||"imageUrl", '' ORDER BY id)) h FROM "CleaningImage" WHERE "createdAt" < '${day(1)}T18:30:00Z'`
};
async function pastRows() { const o = {}; for (const [k, q] of Object.entries(PAST)) { const r = (await sql(q)).rows[0]; o[k] = `${r.n} rows ${r.h}`; } return o; }
const photoDay = {};
async function markWithPhotos(token, list, extra = {}) { // the page's Save, then one photo per Present worker
  const r = await api('POST', '/attendance/bulk', token, { date: today, shift: 'GENERAL', records: list.map((w) => ({ workerId: w.id, status: 'PRESENT', ...extra })) });
  if (r.status >= 300) return r.status + ' ' + r.text.slice(0, 150);
  const ids = r.json().attendanceIdsByWorker;
  for (const w of list) {
    const fd = new FormData(); fd.append('photo', await jpeg(w.name), 'p.jpg');
    const p = await fetch(`${BASE}/api/attendance/${ids[w.id]}/photo`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: fd });
    if (p.status !== 200) return 'photo ' + p.status + ' ' + (await p.text()).slice(0, 150);
  }
  return null;
}
const todayRows = async () => (await sql(`SELECT count(*) FILTER (WHERE a.status='PRESENT') present, count("photoUrl") photos, count("firstIn") first_in, count("lastOut") last_out FROM "Attendance" a JOIN "Organization" o ON o.id=a."orgId" WHERE o.slug='demo-big-hospital' AND date='${today}'`)).rows[0];
async function photoHospital(step) {
  const d = photoDay;
  if (step === 'old') {
    const admin = (await api('POST', '/auth/login', null, { email: 'admin.big@example.com', password: PASSWORD })).json().token;
    const ws = (await api('GET', '/workers?limit=100', admin)).json(); d.workers = (ws.workers || ws).filter((w) => !w.type || w.type === 'WORKER');
    d.sup1 = (await api('POST', '/auth/login', null, { email: 'supervisor1.big@example.com', password: PASSWORD })).json().token;
    d.sup2 = (await api('POST', '/auth/login', null, { email: 'supervisor2.big@example.com', password: PASSWORD })).json().token;
    const err = await markWithPhotos(d.sup1, d.workers.slice(0, 4));
    d.oldRefuses = !!err && /future dates/.test(err);
    if (d.oldRefuses) log('   note: the OLD version refuses attendance for today before 05:30 India time (known)');
    else check('Advanced hospital, old version: 4 workers marked with photos', !err, err);
    return;
  }
  const before = await pastRows();
  const from = step === 'new' ? 4 : 10;
  const n0 = Number((await todayRows()).present);
  let err = await markWithPhotos(d.sup1, d.workers.slice(from, from + 3), step === 'new' ? { was: null } : {});
  check(`Advanced hospital, ${step} version: the same sign-in marks 3 more with photos`, !err, err);
  if (step === 'new') {
    err = await markWithPhotos(d.sup2, d.workers.slice(from + 3, from + 6)); // a page opened before the upgrade sends no "was"
    check('Advanced hospital, new version: an attendance page opened before the upgrade still saves, with photos', !err, err);
  }
  const t = await todayRows(), want = n0 + (step === 'new' ? 6 : 3);
  check(`Advanced hospital, ${step} version: today has ${want} present with photos, First in and Last out empty as always`, Number(t.present) === want && Number(t.photos) === want && Number(t.first_in) === 0 && Number(t.last_out) === 0, JSON.stringify(t));
  const after = await pastRows();
  check(`Advanced hospital, ${step} version: no row of an earlier day changed (all hospitals)`, JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(after) === JSON.stringify(d.past), `${JSON.stringify(d.past)} / ${JSON.stringify(after)}`);
}

// ── Pay: complete past months. The history of about two weeks is copied back over the months before
// (same weekdays), with some leave, absent and half days, a full and a half holiday, and a person who
// joined in the middle of a month. The paid days of every person must be the same before and after.
const monthsBack = (n) => { const [y, m] = day(0).split('-').map(Number); const at = (d) => d.toISOString().slice(0, 10); return { from: at(new Date(Date.UTC(y, m - 1 - n, 1))), to: at(new Date(Date.UTC(y, m - n, 0))) }; };
const PAY_MONTHS = [monthsBack(3), monthsBack(2), monthsBack(1), ...(day(0) > monthsBack(0).from ? [{ from: monthsBack(0).from, to: day(1) }] : [])];
async function fillPastMonths() {
  for (const table of ['Attendance', 'TimePunch']) {
    const cols = (await sql(`SELECT column_name c, data_type t FROM information_schema.columns WHERE table_name='${table}' ORDER BY ordinal_position`)).rows;
    for (let back = 14; back <= 126; back += 14) {
      const pick = cols.map(({ c, t }) => c === 'id' ? 'gen_random_uuid()::text' : c === 'photoUrl' ? 'NULL' : // the old version removes photos over 30 days old by itself
         t === 'date' ? `"${c}" - ${back}` : t.startsWith('timestamp') ? `"${c}" - interval '${back} days'` : `"${c}"`);
      await sql(`INSERT INTO "${table}" (${cols.map(({ c }) => `"${c}"`).join(',')}) SELECT ${pick.join(',')} FROM "${table}" WHERE date BETWEEN '${day(14)}' AND '${day(1)}' ON CONFLICT DO NOTHING`);
    }
  }
  const chance = `('x' || substr(md5(id), 1, 4))::bit(16)::int % 100`;
  await sql(`UPDATE "Attendance" SET status = (CASE WHEN ${chance} < 5 THEN 'LEAVE' WHEN ${chance} < 10 THEN 'ABSENT' ELSE 'HALF_DAY' END)::"AttendanceStatus", "halfDayType" = CASE WHEN ${chance} >= 12 THEN 'FIRST_HALF' END WHERE ${chance} < 15 AND date < '${day(14)}'`);
  await sql(`UPDATE "Worker" SET "createdAt" = "createdAt" - interval '200 days'`);
  await sql(`UPDATE "Organization" SET "createdAt" = "createdAt" - interval '200 days'`);
  await sql(`UPDATE "Worker" SET "dateOfJoin" = '${PAY_MONTHS[1].from.slice(0, 8)}16' WHERE id IN (SELECT DISTINCT ON ("orgId") id FROM "Worker" WHERE type = 'WORKER' ORDER BY "orgId", name DESC)`);
  await sql(`INSERT INTO "Holiday" (id, "orgId", date, name, type) SELECT gen_random_uuid()::text, id, d::date, 'Rehearsal holiday', k FROM "Organization", (VALUES ('${PAY_MONTHS[0].from.slice(0, 8)}14', 'full'), ('${PAY_MONTHS[1].from.slice(0, 8)}12', 'half'), ('${PAY_MONTHS[2].from.slice(0, 8)}10', 'full')) v(d, k) ON CONFLICT DO NOTHING`);
}
async function paidDays() { // hospital, month, person -> the figures salaries are made from
  const out = {};
  for (const code of ['city', 'care', 'night', 'big']) {
    const token = (await api('POST', '/auth/login', null, { email: `admin.${code}@example.com`, password: PASSWORD })).json().token;
    for (const { from, to } of PAY_MONTHS) {
      const r = await api('GET', `/attendance/report?from=${from}&to=${to}`, token);
      if (r.status !== 200) throw new Error(`paid days ${code} ${from} -> ${r.status} ${r.text.slice(0, 200)}`);
      for (const w of r.json().workers) out[`${code} ${from.slice(0, 7)} ${w.worker.name}`] = ['present', 'absent', 'leave', 'halfDay', 'payableDays'].map((k) => `${k} ${w[k]}`).join(', ');
    }
  }
  return out;
}

// ── A phone that still shows the OLD cleaning page (opened before the upgrade, or cached)
// submits a room to the NEW server. Pages and scripts come from the production version's
// files; every /api call goes to the upgraded app.
async function oldPageOnNewServer() {
  const d = dayState; const room = d.rooms[2];
  const { chromium, devices } = require(require.resolve('@playwright/test', { paths: [E2E] }));
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ ...devices['Pixel 7'], serviceWorkers: 'block', baseURL: BASE });
    const page = await ctx.newPage();
    const oldPublic = path.join(OLD, 'public');
    await page.route((u) => u.origin === BASE && !u.pathname.startsWith('/api/'), (route) => {
      const p = new URL(route.request().url()).pathname;
      const m = p.match(/^\/[^/]+\/hk\/([a-z-]+)$/);
      const file = m ? path.join(oldPublic, m[1] + '.html') : /\.(js|css|png|svg|ico|webmanifest|html)$/.test(p) ? path.join(oldPublic, p) : null;
      return file && fs.existsSync(file) ? route.fulfill({ path: file }) : route.continue();
    });
    await page.addInitScript(({ token, user }) => {
      localStorage.setItem('sup_token', token);
      localStorage.setItem('sup_user', JSON.stringify({ id: user.id, name: user.name, orgId: user.orgId }));
      localStorage.setItem('orgSlug', 'demo-city-hospital'); localStorage.setItem('activeModule', 'hk');
    }, { token: d.sup, user: d.supUser });
    const errors = [];
    page.on('pageerror', (e) => { if (e.message) errors.push(e.message); });
    await page.goto(`/demo-city-hospital/hk/supervisor-clean?locationId=${room.id}&name=${encodeURIComponent(room.name)}${room.parentId ? '&floorId=' + room.parentId : ''}`);
    const isOld = await page.locator('script[src*="app.js?v=23"]').count();
    check('old page: the phone really shows the production version\'s cleaning page', isOld === 1, 'the page is not the old one');
    await page.locator('#workerList input[name=workers]').first().waitFor({ timeout: 30000 });
    await page.evaluate(() => { const s = document.getElementById('shift'); if (!s.value) { s.value = [...s.options].map((o) => o.value).find(Boolean); s.dispatchEvent(new Event('change', { bubbles: true })); } });
    const shift = await page.locator('#shift').inputValue();
    const photo = path.join(OUT, 'old-page-photo.jpg');
    fs.writeFileSync(photo, Buffer.from(await (await jpeg('old')).arrayBuffer()));
    await page.locator('#photoInput').setInputFiles(photo);
    await page.locator('#workerList input[name=workers]').first().check();
    if (await page.locator('#lateReasonWrap').isVisible().catch(() => false)) await page.locator('#lateReason').fill('Rehearsal: submitted outside the round window');
    await page.locator('#submitBtn').click();
    await page.locator('#_cfmYes').click();
    const done = await page.locator('#successView').waitFor({ state: 'visible', timeout: 30000 }).then(() => true).catch(() => false);
    const shown = done ? '' : (await page.locator('#formError').textContent().catch(() => '')) || 'no success screen';
    if (!done) await page.screenshot({ path: path.join(OUT, 'old-page-failed.png') });
    check(`old page: submits a room (round ${shift}) to the upgraded server and sees the success screen`, done, shown.trim().slice(0, 160));
    const recs = (await api('GET', `/cleaning-records?locationId=${room.id}&limit=20`, d.admin)).json();
    const todays = (recs.records || recs.data || recs).filter((r) => new Date(new Date(r.cleanedAt).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10) === today);
    check('old page: the record is saved once, with its photo', todays.length === 1 && (todays[0].images || []).length === 1, `${todays.length} record(s) today`);
    check('old page: no script errors', errors.length === 0, errors.join(' | ').slice(0, 200));
  } finally { await browser.close(); }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  log(`0. old version: ${OLD_REF} (${checkOutOldVersion()}); new version: this checkout (${git('rev-parse', '--short', 'HEAD')})`);
  const dataDir = path.join(OUT, 'pgdata');
  fs.rmSync(dataDir, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'e2e', password: 'e2e', port: PG, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'timezone=UTC'], onLog: () => {} });
  await pg.initialise(); await pg.start(); await pg.createDatabase('rehearsal');
  const client = pg.getPgClient('rehearsal', '127.0.0.1'); await client.connect(); sql = (q) => client.query(q);
  const s3 = createFakeS3().listen(S3, '127.0.0.1');
  let app;
  try {
    log('1. database at the production version (its own migrations)');
    prisma(OLD, 'migrate', 'deploy');
    app = await startApp(OLD, 'old');
    log('2. hospitals and history made by the production code');
    const boot = await api('POST', '/auth/bootstrap', null, { adminKey: env.ADMIN_KEY, name: 'Owner', email: 'owner@example.invalid', password: PASSWORD });
    if (![200, 201].includes(boot.status)) throw new Error('bootstrap -> ' + boot.status + ' ' + boot.text.slice(0, 200));
    // Not execFileSync: this process also serves the stand-in photo bucket the seed uploads to.
    await new Promise((res, rej) => {
      const c = spawn(process.execPath, ['scripts/seed-demo.js'], { cwd: OLD, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; });
      c.on('exit', (code) => { log('seed:', o.trim().split('\n').slice(-4).join(' | ')); code === 0 ? res() : rej(new Error('demo data script failed')); });
    });
    await fillPastMonths();
    log('2b. a working day starts on the production version');
    await morningOnOldVersion();
    await photoHospital('old');
    photoDay.past = await pastRows();
    const before = await capture('before'); // includes this morning's work
    const paidBefore = await paidDays();
    await stopApp(app); app = null;

    log('3. upgrade: the dev version\'s migrations on the same database');
    prisma(NEW, 'migrate', 'deploy');
    app = await startApp(NEW, 'new');
    const after = await capture('after'); // before anything new is done
    const paidAfter = await paidDays(), people = Object.keys(paidBefore);
    const payChanged = [...new Set([...people, ...Object.keys(paidAfter)])].filter((k) => paidBefore[k] !== paidAfter[k]);
    fs.writeFileSync(path.join(OUT, 'paid-days.json'), JSON.stringify({ paidBefore, paidAfter }, null, 1));
    check(`paid days of ${PAY_MONTHS.map((m) => m.from.slice(0, 7)).join(', ')} are the same for every person (${people.length} month figures)`, people.length > 0 && !payChanged.length, `${payChanged.length} differ, first: ${payChanged[0]}: ${paidBefore[payChanged[0]]} -> ${paidAfter[payChanged[0]]}`);
    log('3b. the same day goes on after the upgrade');
    await afternoonOnNewVersion();
    await photoHospital('new');
    log('3c. a phone still showing the old cleaning page');
    await oldPageOnNewServer();

    log('4. the same screens, before and after');
    const changed = [];
    for (const k of Object.keys(before)) {
      const d = diff(before[k], after[k], '', []);
      if (d.length) changed.push({ screen: k, differences: d.length, first: d.slice(0, 12) });
    }
    fs.writeFileSync(path.join(OUT, 'changed.json'), JSON.stringify(changed, null, 1));
    if (problems.length) log(`WORKING DAY PROBLEMS: ${problems.length}`);
    log(`${Object.keys(before).length} answers compared; ${Object.keys(before).length - changed.length} identical; ${changed.length} differ (changed.json)`);
    for (const c of changed) log(`  DIFFERS ${c.screen} (${c.differences}): ${c.first[0]}`);
    for (const k of Object.keys(before)) {
      if (before[k].status === 200 && after[k].status !== 200) { log(`  NO LONGER ANSWERS ${k} -> ${after[k].status}`); problems.push(`${k} answered before the upgrade, now ${after[k].status}`); }
    }

    // Speed: a screen that takes clearly longer on the new version, on the same data.
    const slower = Object.keys(timings.before).filter((k) => timings.after[k] > 300 && timings.after[k] > 2 * timings.before[k])
      .map((k) => `${k}: ${timings.before[k]} ms -> ${timings.after[k]} ms`);
    const slowest = Object.entries(timings.after).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, ms]) => `${k.split('?')[0]} ${ms} ms`);
    log(`speed on the same data: slowest after the upgrade: ${slowest.join('; ')}`);
    for (const line of slower) log(`  SLOWER ${line}`);
    if (slower.length) problems.push(`${slower.length} screen(s) more than twice as slow after the upgrade`);

    if (process.env.REHEARSAL_PAGES !== '0') {
      log('5. every screen opened on the upgraded data');
      const r = spawn(process.execPath, [require.resolve('@playwright/test/cli', { paths: [E2E] }), 'test', '-c', 'playwright.dev.config.js'],
        { cwd: E2E, env: { ...process.env, DEV_BASE_URL: BASE, DEMO_PASSWORD: PASSWORD }, stdio: ['ignore', 'pipe', 'pipe'] });
      let outp = ''; r.stdout.on('data', (d) => { outp += d; }); r.stderr.on('data', (d) => { outp += d; });
      await new Promise((res) => r.on('exit', res));
      fs.writeFileSync(path.join(OUT, 'pages.log'), outp);
      log(outp.split('\n').filter((l) => /^\s+(ok|x|✓|✘|-)\s|passed|failed|^\s+\+ /.test(l)).join('\n'));
      if (r.exitCode !== 0) problems.push('a screen did not open on the upgraded data (pages.log)');
    }

    log('6. going back: the OLD version started again on the upgraded database');
    await stopApp(app); app = null;
    app = await startApp(OLD, 'old-again');
    const back = await capture('rolled-back');
    const dead = Object.keys(before).filter((k) => before[k].status === 200 && back[k].status !== 200);
    check(`after a roll-back the old version still answers all ${Object.keys(before).length} screens`, dead.length === 0, dead.join(', ').slice(0, 300));
    let rb = await api('GET', '/attendance/today', dayState.sup);
    check('after a roll-back the supervisor\'s login still works', rb.status === 200, String(rb.status));
    rb = await sendForm('/cleaning-records', dayState.sup, { locationId: dayState.rooms[1].id, shift: 'GENERAL', workerIds: [dayState.workers[0].id] }, true);
    check('after a roll-back the old version sees the cleaning made on the new version (refuses the duplicate)', rb.status === 409, rb.status + ' ' + rb.text.slice(0, 120));
    await photoHospital('old, after going back,');
    log(problems.length ? `RESULT: ${problems.length} problem(s):\n - ${problems.join('\n - ')}` : 'RESULT: no problems. Read the DIFFERS lines: each must be a change this release intends.');
  } finally {
    if (app) await stopApp(app);
    s3.close();
    await client.end().catch(() => {});
    await pg.stop().catch(() => {});
    try { git('worktree', 'remove', '--force', OLD_TREE); } catch (e) { log('could not remove the temporary folder: ' + e.message); }
  }
  if (problems.length) process.exit(1);
})().catch((e) => { console.error('[rehearsal] FAILED:', e.message); process.exit(1); });

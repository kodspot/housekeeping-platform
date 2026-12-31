#!/usr/bin/env node
'use strict';

// Demo hospitals for the dev server (https://app.dev.kodspot.in): made-up people
// and rooms plus two weeks of attendance, cleaning and tickets, so every page has
// something to show and the app can be demonstrated.
//
// deploy-dev.yml runs it after every dev deploy. Safe to repeat: a hospital that
// exists keeps its setup, and only past days that have no records yet are filled
// in, following the hospital's current settings (work shift, cleaning rounds,
// attendance mode, weekly off). Today is never filled, so live use starts clean.
//
// Setup goes through the app's own API, like an admin clicking through the
// pages. Attendance does too (punches and bulk marking accept past dates).
// Cleaning records and tickets are written directly, with the same fields the
// app writes, because the app stamps those with the current time.
//
// Dev server or this machine only: needs DEMO_PASSWORD (only dev has it) and an
// APP_URL of app.dev.kodspot.in or localhost.
//
//   docker compose exec -T api node scripts/seed-demo.js
//   DEMO_DAYS=3 shortens the history (the e2e test uses it).

const PASSWORD = process.env.DEMO_PASSWORD;
const DAYS = Math.min(parseInt(process.env.DEMO_DAYS, 10) || 45, 60); // over 30 days, so older photos can be checked on dev
let host = '';
try { host = new URL(process.env.APP_URL).hostname; } catch { /* missing or invalid: refused below */ }
if (!['app.dev.kodspot.in', '127.0.0.1', 'localhost'].includes(host)) {
  console.error(`seed-demo: refusing to run for APP_URL host "${host}" (dev server or this machine only)`);
  process.exit(1);
}
if (!PASSWORD) {
  console.error('seed-demo: DEMO_PASSWORD is not set');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcrypt');
const sharp = require('sharp');
const { BCRYPT_COST } = require('../src/lib/security');
const { uploadToR2 } = require('../src/lib/r2');

const prisma = new PrismaClient();
const BASE = `http://127.0.0.1:${process.env.PORT || 3000}/api`;

const HOSPITALS = [
  {
    name: 'Demo City Hospital', slug: 'demo-city-hospital', code: 'city', mode: 'semi', weeklyOffDays: [], // open every day
    phone: '9000000001', address: 'Made-up address for demos, Pune',
    admin: 'Priya Sharma',
    workShift: { name: 'Day shift 8 AM - 4 PM', startHour: 8, endHour: 16, breaks: [{ name: 'Tea break', startHour: 10, startMin: 30, durationMins: 15 }, { name: 'Lunch', startHour: 13, durationMins: 30 }] },
    rounds: { MORNING: [8, 12], AFTERNOON: [12, 16] }, // day-time cleaning only
    floors: {
      'Ground Floor': ['Reception', 'OPD 1', 'OPD 2', 'Pharmacy'],
      'First Floor': ['Ward 101', 'Ward 102', 'ICU', 'OT Corridor'],
      'Second Floor': ['Ward 201', 'Ward 202', 'Laboratory', 'Staff Room'],
    },
    supervisors: [['Sunita Deshmukh', 'Female'], ['Rahul Pawar', 'Male']],
    workers: [['Asha Patil', 'Female'], ['Ravi Kumar', 'Male'], ['Meena Shinde', 'Female'], ['Suresh Yadav', 'Male'], ['Lakshmi Nair', 'Female'], ['Imran Shaikh', 'Male'], ['Pooja Jadhav', 'Female'], ['Ganesh More', 'Male']],
  },
  {
    name: 'Demo Care Clinic', slug: 'demo-care-clinic', code: 'care', mode: 'basic', weeklyOffDays: [0], // closed on Sundays
    phone: '9000000002', address: 'Made-up address for demos, Nashik',
    admin: 'Arjun Mehta',
    workShift: { name: 'General 9 AM - 6 PM', startHour: 9, endHour: 18, breaks: [{ name: 'Lunch', startHour: 13, durationMins: 60 }] },
    rounds: { MORNING: [9, 13] },
    floors: {
      'Ground Floor': ['Reception', 'Consultation 1', 'Consultation 2'],
      'First Floor': ['Day Care Ward', 'Procedure Room', 'Washrooms'],
    },
    supervisors: [['Neha Kulkarni', 'Female']],
    workers: [['Kavita Joshi', 'Female'], ['Anil Gaikwad', 'Male'], ['Farah Khan', 'Female'], ['Vijay Salunkhe', 'Male']],
  },
  {
    // Four rounds through the day and night, the night one over midnight: the round times the
    // live hospital uses, so dev shows what a round-the-clock hospital sees.
    name: 'Demo Night Hospital', slug: 'demo-night-hospital', code: 'night', mode: 'semi', weeklyOffDays: [0],
    phone: '9000000003', address: 'Made-up address for demos, Belagavi',
    admin: 'Kiran Rao',
    workShift: { name: '9 AM to 5 PM', startHour: 9, endHour: 17, breaks: [{ name: 'Lunch', startHour: 13, durationMins: 30 }] },
    rounds: { MORNING: [8, 11], AFTERNOON: [11, 17], EVENING: [17, 20], NIGHT: [20, 6] },
    floors: {
      'Ground Floor': ['Casualty', 'OPD 1', 'Pharmacy'],
      'First Floor': ['Ward 11', 'Ward 12', 'ICU'],
    },
    supervisors: [['Savita Hegde', 'Female'], ['Mahesh Naik', 'Male']],
    workers: [['Rekha Gowda', 'Female'], ['Sunil Kamble', 'Male'], ['Anita Desai', 'Female'], ['Prakash Hiremath', 'Male'], ['Shobha Patil', 'Female']],
  },
  {
    // The habits of a hospital that was already working before the January 2027 release (everything
    // here is made up): attendance mode Advanced with a photo, a few
    // people clocked out, no weekly off day, four work shifts, 11 supervisors of whom 5 work daily, 120
    // places. Rooms have Morning and Afternoon, corridors and nurse stations General (220 rounds a day);
    // Evening and Night have times but no place uses them. The same round may be cleaned again. About
    // four rounds in ten are done, one room never.
    name: 'Demo Big Hospital', slug: 'demo-big-hospital', code: 'big', mode: 'advanced', weeklyOffDays: [], existing: true,
    modules: ['hk', 'nursing', 'complaints'], days: 10, duplicates: true, workingSupervisors: 5, doneRate: 0.4, repeatRate: 0.5,
    phone: '9000000005', address: 'Made-up address for demos, Hubballi',
    admin: 'Usha Pai',
    workShift: { name: '9AM TO 5PM', startHour: 9, endHour: 17, breaks: [{ name: 'Tea Break', startHour: 11, durationMins: 15 }, { name: 'Lunch Break', startHour: 13, durationMins: 45 }] },
    moreWorkShifts: [ // with how many of the workers have it
      [10, { name: '8AM TO 4PM', startHour: 8, endHour: 16, breaks: [{ name: 'Lunch Break', startHour: 13, durationMins: 45 }] }],
      [1, { name: 'SUNDAY 8AM TO 3PM', startHour: 8, endHour: 15, breaks: [] }],
      [1, { name: 'SUNDAY 9AM TO 3PM', startHour: 9, endHour: 15, breaks: [] }],
    ],
    rounds: { MORNING: [8, 11], AFTERNOON: [11, 17], EVENING: [17, 20], NIGHT: [20, 6], GENERAL: [8, 17] },
    floors: Object.fromEntries(['Ground Floor', 'First Floor', 'Second Floor', 'Third Floor', 'Fourth Floor'].map((f, n) => [f, [
      ...Array.from({ length: 19 }, (_, i) => ({ name: `Room ${n}${String(i + 1).padStart(2, '0')}`, rounds: ['MORNING', 'AFTERNOON'], frequency: n === 0 && i === 0 ? 'ONCE_DAILY' : 'TWICE_DAILY' })),
      { name: 'Washroom', type: 'WASHROOM', rounds: ['MORNING', 'AFTERNOON'], frequency: 'TWICE_DAILY' },
      ...['A', 'B', 'C'].map((c) => ({ name: `Corridor ${c}`, type: 'CORRIDOR', rounds: ['GENERAL'], frequency: 'ONCE_DAILY' })),
      { name: 'Nurse Station', type: 'NURSE_STATION', rounds: ['GENERAL'], frequency: 'ONCE_DAILY' },
    ]])),
    neverCleaned: 'Room 419',
    supervisors: Array.from({ length: 11 }, (_, i) => [`Supervisor ${String.fromCharCode(65 + i)}`, i % 2 ? 'Male' : 'Female']),
    workers: Array.from({ length: 26 }, (_, i) => [`Staff ${String(i + 1).padStart(2, '0')}`, i % 2 ? 'Male' : 'Female']),
  },
  {
    // The automatic check after each dev deploy (e2e/tests/dev-journey.spec.js) works here: it changes
    // the logo and saves rounds, so the hospitals people test by hand are never touched by it.
    name: 'Robot Check Hospital (automatic, do not use)', slug: 'demo-robot-hospital', code: 'robot', mode: 'semi', weeklyOffDays: [],
    days: 3, // a short history: nobody reads it
    phone: '9000000009', address: 'Made-up address for the automatic check',
    admin: 'Robot Admin',
    workShift: { name: 'Day shift 8 AM - 4 PM', startHour: 8, endHour: 16, breaks: [{ name: 'Lunch', startHour: 13, durationMins: 30 }] },
    rounds: { MORNING: [8, 11], AFTERNOON: [11, 17], EVENING: [17, 20], NIGHT: [20, 6] }, // a round at every hour of the day
    // A fresh room for every run of the day (a room is cleaned once per round): 30 is more than dev deploys in a day.
    floors: { 'Ground Floor': Array.from({ length: 15 }, (_, i) => `Room ${String(i + 1).padStart(2, '0')}`), 'First Floor': Array.from({ length: 15 }, (_, i) => `Room ${i + 16}`) },
    supervisors: [['Robot Supervisor', 'Female']],
    workers: [['Robot Worker', 'Male']],
  },
];
const adminEmail = (h) => `admin.${h.code}@example.com`;
const supervisorEmail = (h, i) => `supervisor${i + 1}.${h.code}@example.com`;

// [days ago, title, priority, status, resolution note]
const TICKETS = [
  [12, 'Water spill near bed 4', 'HIGH', 'RESOLVED', 'Floor mopped and dried, caution sign placed'],
  [9, 'Dustbin overflowing', 'NORMAL', 'RESOLVED', 'Bin emptied and a new liner fitted'],
  [6, 'Washroom smells bad', 'HIGH', 'RESOLVED', 'Deep cleaned and disinfected'],
  [3, 'Dust on the window sills', 'LOW', 'RESOLVED', 'Window sills wiped'],
  [1, 'Stain on the wall near the lift', 'NORMAL', 'IN_PROGRESS'],
  [0, 'Broken glass in the corridor', 'URGENT', 'OPEN'],
];

const rand = (n) => Math.floor(Math.random() * n);
const pick = (list) => list[rand(list.length)];
const shuffle = (list) => [...list].sort(() => Math.random() - 0.5);
// A date in India, `daysAgo` days back, as YYYY-MM-DD.
const istDate = (daysAgo) => new Date(Date.now() + 5.5 * 3600e3 - daysAgo * 86400e3).toISOString().slice(0, 10);
// The moment `minutes` after midnight India time on `date`.
const at = (date, minutes) => new Date(Date.parse(`${date}T00:00:00+05:30`) + minutes * 60e3);

async function api(method, path, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body && JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
// An admin the owner made chooses their own password at first sign-in (M35); the demo keeps the shared one.
async function login(email) {
  const first = await api('POST', '/auth/login', null, { email, password: PASSWORD });
  if (!first.user.mustChangePassword) return first.token;
  return (await api('PATCH', '/auth/password', first.token, { currentPassword: PASSWORD, newPassword: PASSWORD })).token;
}

// A plain coloured "photo" with a tick (the server image has no fonts for text).
const COLOURS = ['#2a7f62', '#3b6ea8', '#8a5a9e', '#b5653a', '#4f8a3a', '#a8483f', '#2f7f8f', '#7a6a2f'];
async function demoPhoto(label) {
  const colour = COLOURS[[...label].reduce((sum, c) => sum + c.charCodeAt(0), 0) % COLOURS.length];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="${colour}"/>`
    + '<rect y="430" width="800" height="170" fill="#000" fill-opacity="0.18"/>'
    + '<path d="M300 300 l70 70 l140 -150" stroke="#fff" stroke-width="36" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  return sharp(Buffer.from(svg)).jpeg().toBuffer();
}
const uploadPhoto = async (label, orgId) => uploadToR2(await demoPhoto(label), 'image/jpeg', orgId);

async function createHospital(h, owner) {
  const org = await api('POST', '/superadmin/organizations', owner, { name: h.name, slug: h.slug, type: 'hospital', phone: h.phone, address: h.address });
  try {
    await api('PATCH', `/superadmin/organizations/${org.id}`, owner, { attendanceMode: h.mode, weeklyOffDays: h.weeklyOffDays, ...(h.modules ? { enabledModules: h.modules } : {}) });
    // As a hospital that existed before the settings did (an older version has no such table).
    if (h.existing && prisma.orgSetting) await prisma.orgSetting.deleteMany({ where: { orgId: org.id } });
    await api('POST', `/superadmin/organizations/${org.id}/admins`, owner, { name: h.admin, email: adminEmail(h), password: PASSWORD });
    const admin = await login(adminEmail(h));

    if (h.duplicates) await prisma.organization.update({ where: { id: org.id }, data: { allowDuplicateCleaning: true } });
    const workShift = await api('POST', '/work-shifts', admin, { ...h.workShift, isDefault: true });
    const shiftOf = []; // worker number → work shift, where it is not the default one
    for (const [people, shift] of h.moreWorkShifts || []) shiftOf.push(...Array(people).fill((await api('POST', '/work-shifts', admin, shift)).id));
    // Rounds not listed are switched off (otherwise they show with default times).
    const allRounds = { MORNING: [6, 12], AFTERNOON: [12, 18], EVENING: [18, 22], NIGHT: [22, 6], ...(h.rounds.GENERAL ? { GENERAL: h.rounds.GENERAL } : {}) };
    await api('PUT', '/shift-config', admin, {
      shifts: Object.entries(allRounds).map(([shift, times]) => {
        const [startHour, endHour] = h.rounds[shift] || times;
        return { shift, startHour, endHour, isActive: !!h.rounds[shift] };
      }),
    });

    const building = await api('POST', '/locations', admin, { name: 'Main Building', type: 'BUILDING' });
    // Every room is scheduled for every round, so completion rates have something to measure.
    const schedule = { frequency: ['ONCE_DAILY', 'TWICE_DAILY', 'THRICE_DAILY'][Object.keys(h.rounds).length - 1] || 'CUSTOM', shifts: Object.keys(h.rounds) };
    let sortOrder = 0;
    for (const [floorName, rooms] of Object.entries(h.floors)) {
      const floor = await api('POST', '/locations', admin, { name: floorName, type: 'FLOOR', parentId: building.id, sortOrder: sortOrder++ });
      for (const place of rooms) {
        const { name, type = 'ROOM', rounds, frequency } = typeof place === 'string' ? { name: place } : place;
        const room = await api('POST', '/locations', admin, { name, type, parentId: floor.id });
        await api('PUT', `/locations/${room.id}/schedule`, admin, rounds ? { shifts: rounds, frequency } : schedule);
      }
    }
    for (const [i, [name, gender]] of h.workers.entries()) {
      const employeeId = `${h.code.toUpperCase()}-${String(i + 1).padStart(3, '0')}`;
      await api('POST', '/workers', admin, { name, gender, employeeId, department: 'Housekeeping', designation: 'Housekeeping Staff', workShiftId: shiftOf[i] || workShift.id });
    }
    for (const [i, [name, gender]] of h.supervisors.entries()) {
      await api('POST', '/supervisors', admin, { name, gender, email: supervisorEmail(h, i), password: PASSWORD, department: 'Housekeeping', designation: 'Floor Supervisor' });
    }
    return admin; // reused for the history, so each hospital signs in once (sign-ins are limited)
  } catch (err) {
    // Half-made hospital: remove it so the next run builds it again from the start.
    await prisma.organization.delete({ where: { id: org.id } }).catch(() => {});
    throw err;
  }
}

// The hospital as it is now on this server, so history follows its current settings.
async function loadHospital(org, h) {
  const orgId = org.id;
  const [people, allSupervisors, rooms, workShift, rounds] = await Promise.all([
    prisma.worker.findMany({ where: { orgId, isActive: true } }),
    prisma.user.findMany({ where: { orgId, role: 'SUPERVISOR', isActive: true } }),
    prisma.location.findMany({ where: { orgId, type: { notIn: ['BUILDING', 'FLOOR'] }, isActive: true }, orderBy: { createdAt: 'asc' }, include: { cleaningSchedules: { select: { shifts: true } } } }),
    prisma.workShift.findFirst({ where: { orgId, isActive: true }, orderBy: { createdAt: 'asc' } }),
    prisma.shiftConfig.findMany({ where: { orgId, isActive: true } }),
  ]);
  // Supervisors whose accounts nobody uses: no attendance, no cleaning records.
  const unused = new Set(h.workingSupervisors ? h.supervisors.slice(h.workingSupervisors).map((_, i) => supervisorEmail(h, h.workingSupervisors + i)) : []);
  const unusedIds = new Set(allSupervisors.filter((u) => unused.has(u.email)).map((u) => u.id));
  const supervisors = allSupervisors.filter((u) => !unusedIds.has(u.id));
  const workers = people.filter((w) => !unusedIds.has(w.linkedUserId));
  return { org, h, workers, supervisors, rooms, workShift, rounds, cleaners: workers.filter((w) => w.type === 'WORKER'), photos: new Map() };
}

async function addTickets(ctx) {
  const { org, rooms, supervisors, cleaners } = ctx;
  for (const [i, [daysAgo, title, priority, status, note]] of TICKETS.entries()) {
    if (daysAgo > DAYS || !rooms.length || !supervisors.length) continue;
    const room = rooms[(i * 5) % rooms.length];
    const by = pick(supervisors);
    const createdAt = daysAgo ? at(istDate(daysAgo), 10 * 60 + rand(240)) : new Date();
    const resolvedAt = status === 'RESOLVED' ? new Date(createdAt.getTime() + (40 + rand(120)) * 60e3) : null;
    await prisma.ticket.create({
      data: {
        orgId: org.id, locationId: room.id, createdById: by.id, title, priority, status,
        assignedToId: status === 'OPEN' ? null : by.id, // picking a ticket up assigns it
        createdAt, updatedAt: resolvedAt || createdAt,
        ...(resolvedAt && {
          resolvedAt, resolvedNote: note,
          resolvedImageUrl: await uploadPhoto(room.name, org.id),
          resolvedWorkers: cleaners.length ? { connect: [{ id: pick(cleaners).id }] } : undefined,
        }),
      },
    });
  }
}

// Fills one past day if it has no records yet. Returns the cleaning records added (or null if skipped).
async function fillDay(ctx, date, adminToken) {
  const { org, h, workers, supervisors, rooms, workShift, rounds, cleaners, photos } = ctx;
  const orgId = org.id;
  const day = new Date(`${date}T00:00:00Z`); // attendance and punch dates are stored as UTC midnight
  if (org.weeklyOffDays.includes(day.getUTCDay())) return null;

  const marked = await prisma.attendance.count({ where: { orgId, date: day } }) + await prisma.timePunch.count({ where: { orgId, date: day } });
  if (!marked && org.attendanceMode !== 'off' && workers.length) {
    const token = await adminToken();
    if (org.attendanceMode === 'basic') {
      const records = workers.map((w) => {
        const r = Math.random();
        if (r < 0.06) return { workerId: w.id, status: 'ABSENT' };
        if (r < 0.1) return { workerId: w.id, status: 'HALF_DAY', halfDayType: 'SECOND_HALF' };
        return { workerId: w.id, status: 'PRESENT' };
      });
      await api('POST', '/attendance/bulk', token, { date, shift: 'GENERAL', records });
    } else if (org.attendanceMode === 'advanced') {
      // As the old version leaves a day: the supervisor's mark, a photo, and the photo's clock-in; no times on the mark.
      // One in six of them is also clocked out, some at lunch time, by the app itself (so with its own hours and mark).
      for (const w of workers) {
        const r = Math.random();
        if (r < 0.12) continue; // not marked: absent, or an off
        const status = r < 0.15 ? 'ABSENT' : r < 0.18 ? 'HALF_DAY' : 'PRESENT', by = pick(supervisors).id;
        const photoUrl = status === 'PRESENT' && r < 0.95 ? await uploadPhoto(w.name, orgId) : null;
        const markedAt = at(date, 8 * 60 + 45 + rand(60));
        await prisma.attendance.create({ data: {
          orgId, workerId: w.id, markedById: by, date: day, shift: 'GENERAL', status, source: 'supervisor', workShiftId: w.workShiftId || (workShift ? workShift.id : null), photoUrl,
          halfDayType: status === 'HALF_DAY' ? 'SECOND_HALF' : null, note: status === 'PRESENT' && !photoUrl ? 'No-selfie reason: phone camera not working' : null, createdAt: markedAt, updatedAt: markedAt,
        } });
        if (photoUrl) await prisma.timePunch.create({ data: { orgId, workerId: w.id, markedById: by, date: day, shift: 'GENERAL', punchType: 'IN', punchTime: markedAt, source: 'supervisor', photoUrl, note: 'Auto punch-in from attendance photo' } });
        if (photoUrl && Math.random() < 0.17) await api('POST', '/time-punch', token, { workerId: w.id, date, shift: 'GENERAL', punchType: 'OUT', punchTime: at(date, Math.random() < 0.3 ? 13 * 60 + rand(30) : 16 * 60 + rand(75)).toISOString() });
      }
    } else if (workShift) {
      // Punches in and out; the app works out present / half day / late itself.
      const start = workShift.startHour * 60 + workShift.startMin;
      const end = workShift.endHour * 60 + workShift.endMin;
      const length = (end - start + 1440) % 1440 || 1440;
      for (const w of workers) {
        const r = Math.random();
        if (r < 0.06) continue; // absent: no punches
        const inAt = r < 0.14 ? start + 15 + rand(30) : start - 10 + rand(18); // some arrive late
        const outAt = r > 0.96 ? start + length / 2 : start + length + rand(15); // a few leave at half time
        await api('POST', '/time-punch', token, { workerId: w.id, date, punchType: 'IN', punchTime: at(date, inAt).toISOString() });
        await api('POST', '/time-punch', token, { workerId: w.id, date, punchType: 'OUT', punchTime: at(date, outAt).toISOString() });
      }
    }
  }

  // Night records are left out: the night before runs past midnight into this day.
  const dayRecords = await prisma.cleaningRecord.count({ where: { orgId, shift: { not: 'NIGHT' }, cleanedAt: { gte: at(date, 0), lt: at(date, 1440) } } });
  if (dayRecords || !supervisors.length) return 0;
  // Cleaning crews come from the staff present that day (anyone, if attendance is off).
  const present = new Set((await prisma.attendance.findMany({ where: { orgId, date: day, status: 'PRESENT' }, select: { workerId: true } })).map((a) => a.workerId));
  const crew = org.attendanceMode === 'off' ? cleaners : cleaners.filter((w) => present.has(w.id));
  if (!crew.length) return 0;

  let added = 0;
  const every = rounds.map((x) => x.shift).filter((x) => x !== 'GENERAL');
  for (const room of rooms) {
    const its = room.cleaningSchedules[0] ? room.cleaningSchedules[0].shifts : every;
    // A few rounds are missed, as in real life; where the hospital allows it, some are cleaned again.
    const todo = rounds.filter((x) => its.includes(x.shift) && Math.random() < (h.doneRate || 0.9) && room.name !== h.neverCleaned);
    for (const round of [...todo, ...todo.filter(() => Math.random() < (h.repeatRate || 0))]) {
      const start = round.startHour * 60 + round.startMin;
      const length = ((round.endHour * 60 + round.endMin) - start + 1440) % 1440 || 1440;
      const cleanedAt = at(date, start + 20 + rand(Math.max(1, length - 40)));
      // The big hospital shows one photo per place again and again: it has over a hundred records a day.
      const imageUrl = (h.repeatRate && photos.get(room.id)) || await uploadPhoto(room.name, orgId);
      photos.set(room.id, imageUrl);
      // Same fields as POST /cleaning-records for an on-time submission.
      await prisma.cleaningRecord.create({
        data: {
          orgId, locationId: room.id, supervisorId: pick(supervisors).id, shift: round.shift,
          cleanedAt, createdAt: cleanedAt, updatedAt: cleanedAt,
          workers: { connect: shuffle(crew).slice(0, 1 + rand(2)).map((w) => ({ id: w.id })) },
          images: { create: [{ imageUrl, createdAt: cleanedAt }] },
        },
      });
      added++;
    }
  }
  return added;
}

// DEV_DEMO_PASSWORD is the password of this demo hospital's logins: a login whose password no
// longer matches it (secret changed, or changed by hand) gets it back, with no change screen and
// its old sign-ins ended, as a password change does. Only these listed demo e-mails, in this hospital.
async function demoPasswords(org, h) {
  const emails = [adminEmail(h), ...h.supervisors.map((_, i) => supervisorEmail(h, i))];
  const users = await prisma.user.findMany({ where: { orgId: org.id, email: { in: emails } }, select: { id: true, email: true, role: true, passwordHash: true, mustChangePassword: true } });
  for (const u of users) {
    // Same password but a change screen pending (the owner reset it): the demo keeps the shared one.
    if (!u.mustChangePassword && u.passwordHash && await bcrypt.compare(PASSWORD, u.passwordHash)) continue;
    await prisma.user.update({
      where: { id: u.id },
      data: { passwordHash: await bcrypt.hash(PASSWORD, BCRYPT_COST), mustChangePassword: false, tokenInvalidBefore: new Date() },
    });
    await prisma.auditLog.create({ data: {
      orgId: org.id, actorType: 'system', actorId: null, action: 'password_changed', entityType: 'User', entityId: u.id,
      newValue: { note: 'Demo login password set from DEV_DEMO_PASSWORD (seed-demo, dev only)' },
    } });
    console.log(`${u.email}: password set to DEMO_PASSWORD`);
  }
}

async function seedHospital(h, getOwner) {
  let org = await prisma.organization.findUnique({ where: { slug: h.slug } });
  if (org?.deletedAt) return console.log(`${h.name}: deleted on this server, left alone`);
  const created = !org;
  let token;
  if (created) {
    token = await createHospital(h, await getOwner());
    org = await prisma.organization.findUnique({ where: { slug: h.slug } });
  }
  if (!created) await demoPasswords(org, h);
  const ctx = await loadHospital(org, h);
  if (created) await addTickets(ctx);

  const adminToken = async () => token || (token = await login(adminEmail(h)));
  let days = 0;
  let records = 0;
  for (let d = Math.min(h.days || DAYS, DAYS); d >= 1; d--) {
    const added = await fillDay(ctx, istDate(d), adminToken);
    if (added) { days++; records += added; }
  }
  console.log(`${h.name}: ${created ? 'created' : 'already there'}; ${records} cleaning records added over ${days} past days`);
}

(async () => {
  let owner;
  const getOwner = async () => owner || (owner = (await api('POST', '/auth/login', null, { adminKey: process.env.ADMIN_KEY })).token);
  let failed = false;
  for (const h of HOSPITALS) {
    try {
      await seedHospital(h, getOwner);
    } catch (err) {
      failed = true;
      console.error(`${h.name}: failed: ${err.message}`);
    }
  }
  // Built from older facts and no longer filled; on dev its logins still follow the shared password.
  const photo = await prisma.organization.findUnique({ where: { slug: 'demo-photo-hospital' } });
  if (photo && !photo.deletedAt) await demoPasswords(photo, { code: 'photo', supervisors: Array(11).fill(null) });
  await prisma.$disconnect();
  if (failed) process.exit(1);
})();

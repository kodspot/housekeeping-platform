'use strict';

// Floor check-in (owner decisions 2026-12-23). A supervisor checks in on a FLOOR-type
// location by scanning its poster (or, with the setting, any room under it). The check-in
// covers that floor and every location under it, until it ends: the end of the supervisor's
// work shift, or midnight India time (hospital setting supervisor.floorCheckInLasts).
// Rooms with no FLOOR above them need no check-in.

const { prisma } = require('../lib/prisma');
const { getSettings } = require('./settings');
const { IST_OFFSET_MS, toISTDateKey, dateKeyToUtcMidnight } = require('./attendance-calendar');

const DAY_MS = 24 * 60 * 60 * 1000;

const istDateStr = toISTDateKey;
// The instant of h:m India time on an India date.
function istAt(dateStr, h, m) { return dateKeyToUtcMidnight(dateStr).getTime() - IST_OFFSET_MS + (h * 60 + m) * 60000; }
function addDays(dateStr, n) { return new Date(Date.parse(dateStr + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10); }

// When a check-in made at scannedAt ends. shifts: the supervisor's work shift for the day
// before (a night shift may still be running) and for the scan's day; null = none known.
// A shift that has not started yet (early arrival) counts; once today's shift is over, or
// with no shift known, the check-in lasts until midnight.
function checkInEndsAt({ scannedAt, lasts, yesterdayShift, todayShift }) {
  const day = istDateStr(scannedAt);
  const midnight = new Date(istAt(addDays(day, 1), 0, 0));
  if (lasts === 'DAY_END') return midnight;
  const t = scannedAt.getTime();
  const windowOf = (shift, d) => {
    const start = istAt(d, shift.startHour, shift.startMin || 0);
    let end = istAt(d, shift.endHour, shift.endMin || 0);
    if (end <= start) end += DAY_MS; // night shift: ends the next morning
    return { start, end };
  };
  if (yesterdayShift) {
    const w = windowOf(yesterdayShift, addDays(day, -1));
    if (w.start <= t && t < w.end) return new Date(w.end);
  }
  if (todayShift) {
    const w = windowOf(todayShift, day);
    if (t < w.end) return new Date(w.end);
  }
  return midnight;
}

// The location and its parents, nearest first (the tree is shallow; capped against loops).
async function withAncestors(orgId, locationId) {
  const chain = [];
  let id = locationId;
  while (id && chain.length < 12) {
    const loc = await prisma.location.findFirst({
      where: { id, orgId },
      select: { id: true, name: true, type: true, parentId: true, isActive: true }
    });
    if (!loc) break;
    chain.push(loc);
    id = loc.parentId;
  }
  return chain;
}

// "Main Building → Floor 2" for messages.
function pathName(chain, floorId) {
  const i = chain.findIndex((l) => l.id === floorId);
  return chain.slice(i).reverse().map((l) => l.name).join(' → ');
}

// The supervisor's work shift on an India date: the one on their own attendance that day,
// else (only when asked) the hospital's default shift.
async function shiftOn(orgId, workerId, dateStr, defaultShiftId) {
  if (workerId) {
    const att = await prisma.attendance.findFirst({
      where: { orgId, workerId, date: new Date(dateStr + 'T00:00:00Z'), workShiftId: { not: null } },
      orderBy: { updatedAt: 'desc' },
      select: { workShift: { select: { startHour: true, startMin: true, endHour: true, endMin: true } } }
    });
    if (att && att.workShift) return att.workShift;
  }
  if (!defaultShiftId) return null;
  return prisma.workShift.findFirst({
    where: { id: defaultShiftId, orgId },
    select: { startHour: true, startMin: true, endHour: true, endMin: true }
  });
}

async function endsAtFor(orgId, supervisorId, scannedAt, lasts) {
  if (lasts === 'DAY_END') return checkInEndsAt({ scannedAt, lasts });
  const [org, worker] = await Promise.all([
    prisma.organization.findUnique({ where: { id: orgId }, select: { defaultWorkShiftId: true } }),
    prisma.worker.findFirst({ where: { orgId, linkedUserId: supervisorId }, select: { id: true } })
  ]);
  const day = istDateStr(scannedAt);
  const workerId = worker && worker.id;
  const [yesterdayShift, todayShift] = await Promise.all([
    workerId ? shiftOn(orgId, workerId, addDays(day, -1), null) : null, // only a shift they really worked
    shiftOn(orgId, workerId, day, org && org.defaultWorkShiftId)
  ]);
  return checkInEndsAt({ scannedAt, lasts, yesterdayShift, todayShift });
}

// The hospital's check-in rules, as the phone needs them. Not asked when attendance is off.
async function checkInRules(orgId) {
  const [settings, org] = await Promise.all([
    getSettings(orgId),
    prisma.organization.findUnique({ where: { id: orgId }, select: { attendanceMode: true } })
  ]);
  const attendanceMode = (org && org.attendanceMode) || 'basic';
  return {
    required: settings['supervisor.floorCheckInRequired'] === true && attendanceMode !== 'off',
    selfie: settings['supervisor.floorCheckInSelfie'],
    roomQrChecksIn: settings['supervisor.roomQrChecksIn'] === true,
    lasts: settings['supervisor.floorCheckInLasts'],
    attendanceMode
  };
}

// Whether a supervisor needs a floor check-in to submit cleaning for a location at time `at`
// (the moment Submit was pressed). null = no check-in needed (setting off, attendance off,
// no FLOOR above the location, pressed before the setting was switched on, or covered by a
// check-in on any FLOOR above it). Otherwise { floorId, floorName } of the nearest floor.
async function checkInNeeded(orgId, supervisorId, locationId, at) {
  const rules = await checkInRules(orgId);
  if (!rules.required) return null;
  const row = await prisma.orgSetting.findUnique({
    where: { orgId_key: { orgId, key: 'supervisor.floorCheckInRequired' } }, select: { updatedAt: true }
  });
  if (row && at < row.updatedAt) return null; // pressed before an admin switched it on (decision 7)
  const chain = await withAncestors(orgId, locationId);
  const floors = chain.filter((l) => l.type === 'FLOOR');
  if (!floors.length) return null; // decision 10
  const covering = await prisma.floorCheckIn.findFirst({
    where: { orgId, supervisorId, locationId: { in: floors.map((f) => f.id) }, scannedAt: { lte: at }, endsAt: { gt: at } },
    select: { id: true }
  });
  if (covering) return null;
  return { floorId: floors[0].id, floorName: pathName(chain, floors[0].id), roomQrChecksIn: rules.roomQrChecksIn, lasts: rules.lasts };
}

// With "a room's QR counts", the room scanned for cleaning checks the supervisor in on its
// floor, as of the moment Submit was pressed.
async function roomQrCheckIn(orgId, supervisorId, needs, at) {
  const endsAt = await endsAtFor(orgId, supervisorId, at, needs.lasts);
  return prisma.floorCheckIn.create({
    data: {
      orgId, supervisorId, locationId: needs.floorId, date: new Date(istDateStr(at) + 'T00:00:00Z'),
      scannedAt: at, endsAt, method: 'ROOM_QR', byUserId: supervisorId
    }
  });
}

module.exports = { istAt, checkInEndsAt, withAncestors, pathName, endsAtFor, checkInRules, checkInNeeded, roomQrCheckIn, istDateStr };

'use strict';

// Hospital settings (owner decision 2026-12-07). Every setting a hospital can change is
// listed here once, with its default; a hospital's own choice is an OrgSetting row. Only
// hospital admins and the super admin change them (routes/settings.js), with the password
// asked again, and each change is kept in AuditLog (action setting_changed) for history and
// restore. New features add their settings here; screens and checks read getSettings().
//
// Fields: group (heading on the Settings page), label, help, type ('boolean' | 'choice'),
// choices ({ VALUE: 'shown text' }) for 'choice', default (what every hospital gets), and
// newHospitalDefault (a different starting value for hospitals created from now on).
// monthly: true keeps, in a second row '<key>.months', which value applied from which month
// ([{ from: 'YYYY-MM' | null, value }]): reports count each month by the value it had.

const { prisma } = require('../lib/prisma');
const { auditInTransaction } = require('../lib/audit');

const INDIA_OFFSET_MS = 330 * 60 * 1000; // India is 330 minutes ahead of UTC

const SETTINGS = Object.freeze({
  'supervisor.floorCheckInRequired': {
    group: 'Supervisors & floors',
    label: 'Floor check-in before cleaning',
    help: 'A supervisor must scan the floor\'s check-in poster (printed from Locations for places of type Floor) before submitting cleaning for rooms on that floor. Until then the supervisor\'s phone shows "Floor check-in needed" in place of the cleaning form. Their own attendance for the day comes first. It lasts as set below; a supervisor can check in on any number of floors, and several supervisors can work the same floor. Rooms with no Floor above them need none. Not asked while attendance is switched off for the hospital.',
    type: 'boolean',
    default: false, // hospitals already working when this arrived keep working as before
    newHospitalDefault: true
  },
  'supervisor.floorCheckInSelfie': {
    group: 'Supervisors & floors',
    label: 'Selfie when checking in on a floor',
    help: 'The supervisor\'s own photo. "First check-in of the day only": the selfie taken with their own attendance is enough, and each floor needs only the scan. "Every floor": a new selfie with every floor check-in made on the Scan screen.',
    type: 'choice',
    choices: { FIRST_OF_DAY: 'First check-in of the day only', EVERY_FLOOR: 'Every floor' },
    default: 'FIRST_OF_DAY'
  },
  'supervisor.roomQrChecksIn': {
    group: 'Supervisors & floors',
    label: 'A room\'s QR also counts as the floor check-in',
    help: 'For buildings where the floor poster is far away or missing: a room\'s own QR is enough. The supervisor\'s phone offers "Check in on this room\'s floor" on the room, and submitting the room\'s cleaning record checks them in. Has no effect while the floor check-in above is switched off.',
    type: 'boolean',
    default: false
  },
  'supervisor.floorCheckInLasts': {
    group: 'Supervisors & floors',
    label: 'A floor check-in lasts until',
    help: 'After this the supervisor scans the floor\'s check-in poster again.',
    type: 'choice',
    choices: { WORK_SHIFT_END: 'The end of the supervisor\'s work shift', DAY_END: 'The end of the day (midnight, India time)' },
    default: 'WORK_SHIFT_END'
  },
  'attendance.clockTimes': {
    group: 'Attendance',
    label: 'Keep start and finish times',
    help: 'For hospitals with attendance mode Semi or Advanced. On: saving attendance also clocks people in, the supervisor is asked for the start time when she saves late, and for the finish time of people nobody clocked out. Off: attendance is marked with a photo or a reason and nobody is asked about times; the Punch IN and Punch OUT buttons still work for those who use them. Payable days are the same either way.',
    type: 'boolean',
    default: false, // hospitals already working when this arrived are not asked anything new
    newHospitalDefault: true
  },
  'attendance.workerQr': {
    group: 'Attendance',
    label: 'People mark their own attendance from the floor QR',
    help: 'For attendance mode Advanced. On: anyone who opens the floor\'s attendance QR can pick a name and mark it Present with a photo; a mark made by a supervisor or the admin is never changed by it. Off: only supervisors and the admin mark attendance. Switch it off when your supervisors mark everyone.',
    type: 'boolean',
    default: true, // as it was
    newHospitalDefault: false
  },
  'attendance.overtimeAfter': {
    group: 'Attendance',
    label: 'Overtime counts after',
    help: 'How long a person must stay past the end of their work shift before it counts as overtime. From then on all the time after the shift\'s end counts. With "1 hour" and a shift ending at 5:00: leaving at 5:30 is no overtime, 6:00 is 1 hour, 6:45 is 1 hour 45 minutes. Time that only makes up a late start is not overtime, and coming early is recorded but is not overtime. The real clock-in and clock-out times are always kept. Applies to days judged from now on; used only where the hospital records clock-in and clock-out.',
    type: 'choice',
    choices: { 0: 'Any time after the shift ends', 15: '15 minutes', 30: '30 minutes', 45: '45 minutes', 60: '1 hour', 90: '1 hour 30 minutes', 120: '2 hours' },
    default: '60'
  },
  'attendance.offCounting': {
    group: 'Attendance',
    label: 'Weekly offs and holidays are counted',
    help: 'How the monthly report counts payable days. "Fixed weekly off days": the weekly off days set for the hospital (Sunday unless the platform owner changed them) are off for everyone. "Flexible offs": the hospital works every day, and each person gets as many offs in a month as that month has of those weekdays (4 or 5 Sundays), taken on any day: a day not worked counts as an off first, and as Absent only after the month\'s offs are used. In both, offs and holidays are counted only for the days a person was employed, the same day is never paid twice, and work on an off or on a holiday is shown separately. "As before" keeps the old counting: every weekly-off day and holiday of the period is paid to everyone. A change starts with the month in which you make it; earlier months keep their counting.',
    type: 'choice',
    choices: {
      CLASSIC: 'As before',
      FIXED: 'Fixed weekly off days',
      FLEXIBLE: 'Flexible offs: each person takes them on any day'
    },
    default: 'CLASSIC', // hospitals already working when this arrived keep their counting
    newHospitalDefault: 'FLEXIBLE', // owner 2026-12-31: as many offs as the month has Sundays, on any day
    monthly: true // each change is kept with its month, so earlier months keep their counting
  },
  // Four rules of the paid days where hospitals differ (owner 2026-12-30). Each starts as the
  // counting is today, so no hospital's numbers move until its admin chooses. They apply to
  // "the same days for everyone" and "offs on any day", never to the old counting ("As before").
  'attendance.holidayOnOffDay': {
    group: 'Attendance',
    label: 'A holiday on a day that counts for offs',
    help: 'For people who take their offs on any day: a month gives as many offs as it has of the counted weekdays (Sundays). When a holiday falls on one of those days: "One paid day" pays the holiday, and that Sunday gives no off (the month then has one off less). "The holiday, and the off is still given" pays the holiday and keeps as many offs as the month has Sundays. People with fixed off days are not affected: their off day is the one paid day (the holiday itself is paid where weekly offs are not paid days). Not used while the hospital counts "As before". A change starts with the month in which you make it.',
    type: 'choice',
    choices: { ONE: 'One paid day: the holiday', BOTH: 'The holiday, and the off is still given' },
    default: 'ONE',
    newHospitalDefault: 'BOTH',
    monthly: true
  },
  'attendance.unusedOffs': {
    group: 'Attendance',
    label: 'Offs not taken by the end of the month',
    help: 'For people who take their offs on any day and worked on days they could have taken off. "Are paid" adds every off of the month to the payable days, taken or not (the ones not taken are shown as "off days worked"). "Are not paid" adds only the offs that were taken; the others are still shown, and lapse. Nothing is carried to the next month. Not used while the hospital counts "As before". A change starts with the month in which you make it.',
    type: 'choice',
    choices: { PAID: 'Are paid (as "off days worked")', LAPSE: 'Are not paid (they lapse)' },
    default: 'PAID',
    newHospitalDefault: 'LAPSE', // owner 2026-12-31: unused offs end with the month, no extra pay
    monthly: true
  },
  'attendance.weeklyOffPaid': {
    group: 'Attendance',
    label: 'Weekly offs are paid days',
    help: 'On: an off day adds one payable day. Off: off days are still shown as offs (never as absences) but add nothing to the payable days, for staff who are paid only for the days they work. Work on an off day counts as a day worked either way, and holidays and Leave days stay paid. Not used while the hospital counts "As before". A change starts with the month in which you make it.',
    type: 'boolean',
    default: true,
    monthly: true
  },
  'attendance.leavePaid': {
    group: 'Attendance',
    label: 'Leave days are paid',
    help: 'The month\'s weekly offs come first: for people who take their offs on any day, a day marked Leave uses up an off while one is left. This decides the Leave days after that (with fixed weekly off days: every Leave day). "Every Leave day" pays Regular Leave and Paid Leave alike. "Only Paid Leave" pays a day the supervisor marked Paid Leave; Regular Leave adds nothing. "No Leave day" pays neither: every day beyond the offs lowers the payable days. Leave is always shown as Leave, never as Absent. Not used while the hospital counts "As before". A change starts with the month in which you make it.',
    type: 'choice',
    choices: { ALL: 'Every Leave day', MARKED: 'Only Paid Leave', NONE: 'No Leave day' },
    default: 'ALL', // as it was
    newHospitalDefault: 'MARKED',
    monthly: true
  },
  'cleaning.vacantRooms': {
    group: 'Cleaning',
    label: 'Vacant rooms',
    help: 'A supervisor can mark a patient room (Room, ICU, Ward) empty with one photo. Until someone marks it occupied, cleaning rounds that start while it is empty are not required and are shown as "vacant", not "missed". Switching this off stops new marks; rooms already marked stay as they are.',
    type: 'boolean',
    default: false, // hospitals already working when this arrived keep working as before
    newHospitalDefault: true
  }
});

// The India month 'YYYY-MM' of now, or of `ahead` months later.
function indiaMonth(ahead = 0) {
  const d = new Date(Date.now() + INDIA_OFFSET_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + ahead, 1)).toISOString().slice(0, 7);
}

// A monthly value's history ([{ from: 'YYYY-MM' | null, value }]) with a value that starts in
// `month`: the months before it keep what they had. oldValue: what applied when no history
// was kept yet.
function monthsWith(history, oldValue, month, value) {
  const earlier = (Array.isArray(history) && history.length ? history : [{ from: null, value: oldValue }])
    .filter((e) => e.from === null || e.from < month);
  return [...earlier, { from: month, value }];
}

// The value a history gives a month: its last entry that started by then.
function valueInMonth(history, month, fallback) {
  let value = fallback;
  for (const e of Array.isArray(history) ? history : []) { if (e.from === null || e.from <= month) value = e.value; }
  return value;
}

// Writes the history row '<key>.months' of a monthly value, inside the caller's transaction.
async function keepMonth(tx, { orgId, key, oldValue, value, month, actorId }) {
  const monthsKey = key + '.months';
  const saved = await tx.orgSetting.findUnique({ where: { orgId_key: { orgId, key: monthsKey } } });
  const months = monthsWith(saved && saved.value, oldValue, month, value);
  await tx.orgSetting.upsert({
    where: { orgId_key: { orgId, key: monthsKey } },
    create: { orgId, key: monthsKey, value: months, updatedById: actorId },
    update: { value: months, updatedById: actorId }
  });
  return months;
}

function isValid(def, value) {
  if (def.type === 'boolean') return typeof value === 'boolean';
  if (def.type === 'choice') return typeof value === 'string' && Object.prototype.hasOwnProperty.call(def.choices, value);
  return false;
}

// A setting's value now, from the saved rows (Map key => value). A monthly setting's is the one
// in force this month: the value chosen last may only start next month.
function valueNow(key, def, saved) {
  const chosen = saved.has(key) && isValid(def, saved.get(key)) ? saved.get(key) : def.default;
  const months = def.monthly ? saved.get(key + '.months') : null;
  if (!Array.isArray(months) || !months.length) return chosen;
  const now = valueInMonth(months, indiaMonth(), def.default);
  return isValid(def, now) ? now : def.default;
}

// { key: value } for every setting: the hospital's choice, or the default.
async function getSettings(orgId) {
  const rows = await prisma.orgSetting.findMany({ where: { orgId }, select: { key: true, value: true } });
  const saved = new Map(rows.map((r) => [r.key, r.value]));
  const out = {};
  for (const [key, def] of Object.entries(SETTINGS)) out[key] = valueNow(key, def, saved);
  return out;
}

// One setting's value, read alone (not for monthly ones).
async function settingOf(orgId, key) {
  const def = SETTINGS[key];
  const row = await prisma.orgSetting.findUnique({ where: { orgId_key: { orgId, key } }, select: { value: true } });
  return row && isValid(def, row.value) ? row.value : def.default;
}
// Whether this hospital keeps start and finish times.
const keepsClockTimes = (orgId) => settingOf(orgId, 'attendance.clockTimes');

// The Settings page: every setting with its value, default and who last changed it.
async function describeSettings(orgId) {
  const rows = await prisma.orgSetting.findMany({ where: { orgId } });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const saved = new Map(rows.map((r) => [r.key, r.value]));
  const userIds = [...new Set(rows.map((r) => r.updatedById).filter(Boolean))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const names = new Map(users.map((u) => [u.id, u.name]));
  const groups = [];
  for (const [key, def] of Object.entries(SETTINGS)) {
    const row = byKey.get(key);
    const value = valueNow(key, def, saved);
    let group = groups.find((g) => g.name === def.group);
    if (!group) { group = { name: def.group, settings: [] }; groups.push(group); }
    group.settings.push({
      key, group: def.group, label: def.label, help: def.help, type: def.type,
      choices: def.choices || null, default: def.default, value,
      isDefault: !row, // no choice saved: the default applies (a person's choice shows who made it)
      changedAt: row ? row.updatedAt : null,
      changedBy: row ? (names.get(row.updatedById) || null) : null
    });
  }
  return { groups };
}

// Saves one setting and its history row together, so the history is never missing a change.
async function changeSetting({ orgId, key, value, actor, ctx }) {
  const def = SETTINGS[key];
  return prisma.$transaction(async (tx) => {
    const row = await tx.orgSetting.findUnique({ where: { orgId_key: { orgId, key } } });
    const oldValue = row && isValid(def, row.value) ? row.value : def.default;
    await tx.orgSetting.upsert({
      where: { orgId_key: { orgId, key } },
      create: { orgId, key, value, updatedById: actor.id },
      update: { value, updatedById: actor.id }
    });
    // The new value starts with this month (India time); earlier months keep what they had.
    if (def.monthly) await keepMonth(tx, { orgId, key, oldValue, value, month: indiaMonth(), actorId: actor.id });
    await auditInTransaction(tx, {
      orgId, actorType: actor.role.toLowerCase(), actorId: actor.id,
      action: 'setting_changed', entityType: 'OrgSetting', entityId: key,
      oldValue: { value: oldValue }, newValue: { value },
      ipAddress: ctx.ipAddress, userAgent: ctx.userAgent
    });
    return { key, oldValue, value };
  });
}

async function settingHistory(orgId, key, limit = 20) {
  const rows = await prisma.auditLog.findMany({
    where: { orgId, action: 'setting_changed', entityType: 'OrgSetting', entityId: key },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: { createdAt: true, actorId: true, actorType: true, oldValue: true, newValue: true }
  });
  const ids = [...new Set(rows.map((r) => r.actorId).filter(Boolean))];
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  const names = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({
    at: r.createdAt,
    by: names.get(r.actorId) || r.actorType,
    oldValue: r.oldValue ? r.oldValue.value : null,
    newValue: r.newValue ? r.newValue.value : null
  }));
}

// Settings rows for a hospital created from now on, where its starting value differs from
// the default (used inside the organization create).
function newHospitalSettings() {
  return Object.entries(SETTINGS)
    .filter(([, def]) => 'newHospitalDefault' in def && def.newHospitalDefault !== def.default)
    .map(([key, def]) => ({ key, value: def.newHospitalDefault }));
}

module.exports = { SETTINGS, isValid, getSettings, settingOf, keepsClockTimes, describeSettings, changeSetting, settingHistory, newHospitalSettings, indiaMonth, monthsWith, valueInMonth, keepMonth };

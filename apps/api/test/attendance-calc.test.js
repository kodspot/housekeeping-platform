'use strict';

// Tests for recalculateAndPersist() in services/attendance-calc.js.
// Prisma is replaced with an in-memory stub, so no database is needed.
// Run from apps/api: npm test

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const ORG_ID = 'org-1';
const WORKER_ID = 'worker-1';
const ACTOR_ID = 'user-1';
const DATE = '2026-10-19';
const SHIFT = 'GENERAL';

// 09:00–17:00 IST with a 30 min lunch at 13:00 → 450 expected work minutes
const SHIFT_CONFIG = {
  startHour: 9, startMin: 0, endHour: 17, endMin: 0, graceMinutes: 10,
  breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }]
};

// Wall-clock IST time on DATE → UTC Date (IST = UTC+05:30)
function ist(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, 19, h, m) - 330 * 60000);
}

function punch(punchType, hhmm, note) {
  return { punchType, punchTime: ist(hhmm), note: note || null };
}

// ── Prisma stub ──
const state = {};

const fakePrisma = {
  timePunch: {
    findMany: async () => state.punches,
    deleteMany: (args) => ({ op: 'timePunch.deleteMany', args }),
    createMany: (args) => ({ op: 'timePunch.createMany', args })
  },
  organization: { findUnique: async () => state.org },
  workShift: { findUnique: async () => state.shift },
  shiftConfig: { findFirst: async () => state.shift },
  attendance: {
    findUnique: async () => state.existingAttendance,
    upsert: async (args) => {
      state.upsertCalls.push(args);
      const data = state.existingAttendance ? args.update : args.create;
      return { id: 'attendance-1', ...data, worker: { id: WORKER_ID, name: 'Test Worker', employeeId: 'E-1' } };
    }
  },
  $transaction: async (ops) => {
    state.transactions.push(ops);
    return ops;
  }
};

const prismaPath = require.resolve('../src/lib/prisma');
const stub = new Module(prismaPath, module);
stub.filename = prismaPath;
stub.loaded = true;
stub.exports = { prisma: fakePrisma };
require.cache[prismaPath] = stub;

const { recalculateAndPersist, markSuggestion } = require('../src/services/attendance-calc');

function metrics(data) {
  return {
    firstIn: data.firstIn,
    lastOut: data.lastOut,
    totalWorkMins: data.totalWorkMins,
    totalBreakMins: data.totalBreakMins,
    expectedWorkMins: data.expectedWorkMins,
    overtimeMins: data.overtimeMins,
    shortfallMins: data.shortfallMins,
    lateByMins: data.lateByMins,
    earlyByMins: data.earlyByMins,
    punchCount: data.punchCount
  };
}

const FULL_DAY_SEMI = {
  firstIn: ist('09:00'),
  lastOut: ist('17:00'),
  totalWorkMins: 450,
  totalBreakMins: 30,
  expectedWorkMins: 450,
  overtimeMins: 0,
  shortfallMins: 0,
  lateByMins: 0,
  earlyByMins: 0,
  punchCount: 2
};

beforeEach(() => {
  state.punches = [punch('IN', '09:00'), punch('OUT', '17:00')];
  state.org = { attendanceMode: 'semi', presentThreshold: 0.75, halfDayThreshold: 0.40 };
  state.shift = { ...SHIFT_CONFIG };
  state.existingAttendance = null;
  state.upsertCalls = [];
  state.transactions = [];
});

test('preserves manual ADMIN status while updating time metrics', async () => {
  state.existingAttendance = {
    id: 'attendance-1', status: 'HALF_DAY', halfDayType: 'FIRST_HALF', source: 'admin',
    markedBy: { role: 'ADMIN' }
  };

  // Regression: this used to persist and then throw
  // "ReferenceError: preservedManualAdminStatus is not defined".
  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);

  assert.equal(result.preservedManualAdminStatus, true);
  assert.equal(result.summary.autoStatus, 'PRESENT');
  assert.equal(state.upsertCalls.length, 1);

  const { update } = state.upsertCalls[0];
  assert.equal(update.status, 'HALF_DAY');
  assert.equal(update.source, 'admin');
  assert.equal(update.halfDayType, 'FIRST_HALF');
  assert.deepEqual(metrics(update), FULL_DAY_SEMI);
  assert.equal(result.attendance.status, 'HALF_DAY');
});

test('preserves manual SUPER_ADMIN status', async () => {
  state.existingAttendance = {
    id: 'attendance-1', status: 'ABSENT', halfDayType: null, source: 'admin',
    markedBy: { role: 'SUPER_ADMIN' }
  };

  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);

  assert.equal(result.preservedManualAdminStatus, true);
  const { update } = state.upsertCalls[0];
  assert.equal(update.status, 'ABSENT');
  assert.equal(update.source, 'admin');
  assert.equal(update.halfDayType, null);
  assert.deepEqual(metrics(update), FULL_DAY_SEMI);
});

test('automatic path: new record gets auto status and semi-mode auto-breaks', async () => {
  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);

  assert.equal(result.preservedManualAdminStatus, false);
  assert.equal(result.attendance.status, 'PRESENT');

  const { where, create, update } = state.upsertCalls[0];
  assert.deepEqual(where, { workerId_date_shift: { workerId: WORKER_ID, date: new Date(DATE + 'T00:00:00Z'), shift: SHIFT } });
  assert.equal(create.status, 'PRESENT');
  assert.equal(create.source, 'auto');
  assert.equal(create.orgId, ORG_ID);
  assert.equal(create.markedById, ACTOR_ID);
  assert.equal(create.workShiftId, null);
  assert.deepEqual(metrics(create), FULL_DAY_SEMI);
  assert.equal(update.status, 'PRESENT');
  assert.equal(update.source, 'auto');
  assert.equal(update.halfDayType, null);

  // Auto-break punches are replaced atomically (delete + create in one transaction)
  assert.equal(state.transactions.length, 1);
  const [del, ins] = state.transactions[0];
  assert.equal(del.op, 'timePunch.deleteMany');
  assert.equal(del.args.where.isAutoBreak, true);
  assert.equal(ins.op, 'timePunch.createMany');
  assert.deepEqual(
    ins.args.data.map(p => [p.punchType, p.punchTime.toISOString(), p.isAutoBreak, p.note]),
    [
      ['OUT', ist('13:00').toISOString(), true, 'Lunch'],
      ['IN', ist('13:30').toISOString(), true, 'Lunch']
    ]
  );
});

// Owner decision 2026-12-30 (W16): a person sets the day's mark and a clock-out never changes
// it. Until then this test expected the supervisor's Present to become Half day ("auto").
test('a supervisor\'s mark stays when the hours are short: the hours only suggest', async () => {
  state.existingAttendance = {
    id: 'attendance-1', status: 'PRESENT', halfDayType: null, source: 'supervisor',
    markedBy: { role: 'SUPERVISOR' }
  };
  state.punches = [punch('IN', '09:00'), punch('OUT', '13:00')];

  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);

  assert.equal(result.preservedManualAdminStatus, false);
  const { update } = state.upsertCalls[0];
  assert.equal(update.status, 'PRESENT');
  assert.equal(update.source, 'supervisor');
  assert.equal(update.halfDayType, null);
  assert.equal(result.summary.autoStatus, 'HALF_DAY');
  assert.deepEqual(markSuggestion(result), {
    attendanceId: 'attendance-1', status: 'HALF_DAY', halfDayType: 'FIRST_HALF', workedMins: 240, expectedMins: 450
  });
  assert.deepEqual(metrics(update), {
    firstIn: ist('09:00'),
    lastOut: ist('13:00'),
    totalWorkMins: 240,
    totalBreakMins: 0,
    expectedWorkMins: 450,
    overtimeMins: 0,
    shortfallMins: 210,
    lateByMins: 0,
    earlyByMins: 240,
    punchCount: 2
  });
  // Work ended before lunch, so no auto-break punches are created
  assert.equal(state.transactions[0].length, 1);
});

test('a Half day set by the supervisor stays after a full day of hours, and nothing is suggested', async () => {
  state.existingAttendance = {
    id: 'attendance-1', status: 'HALF_DAY', halfDayType: 'SECOND_HALF', source: 'supervisor',
    markedBy: { role: 'SUPERVISOR' }
  };

  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);

  const { update } = state.upsertCalls[0];
  assert.deepEqual([update.status, update.halfDayType, update.source], ['HALF_DAY', 'SECOND_HALF', 'supervisor']);
  assert.equal(markSuggestion(result), null);
});

test('coming late and leaving on time suggests the second half; a full day suggests nothing', async () => {
  state.existingAttendance = { id: 'attendance-1', status: 'PRESENT', halfDayType: null, source: 'supervisor', markedBy: { role: 'SUPERVISOR' } };
  state.punches = [punch('IN', '13:30'), punch('OUT', '17:00')];
  assert.equal(markSuggestion(await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null)).halfDayType, 'SECOND_HALF');

  state.punches = [punch('IN', '09:00'), punch('OUT', '17:00')];
  assert.equal(markSuggestion(await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null)), null);
  assert.equal(markSuggestion(null), null);
});

test('break end (advanced mode, work shift): recalculates and persists', async () => {
  state.org.attendanceMode = 'advanced';
  state.punches = [
    punch('IN', '09:00'),
    punch('OUT', '13:00', 'Lunch'), // break start
    punch('IN', '13:30', 'Lunch')   // break end
  ];

  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, 'ws-1');

  assert.equal(result.preservedManualAdminStatus, false);
  assert.equal(state.transactions.length, 0); // no auto-breaks outside semi mode
  const { create, update } = state.upsertCalls[0];
  assert.equal(create.workShiftId, 'ws-1');
  assert.equal(update.workShiftId, 'ws-1');
  assert.equal(update.status, 'PRESENT');
  // The open pair after break end is closed at shift end
  assert.deepEqual(metrics(update), {
    firstIn: ist('09:00'),
    lastOut: ist('17:00'),
    totalWorkMins: 450,
    totalBreakMins: 30,
    expectedWorkMins: 450,
    overtimeMins: 0,
    shortfallMins: 0,
    lateByMins: 0,
    earlyByMins: 0,
    punchCount: 3
  });
});

test('returns null without persisting when there are no punches', async () => {
  state.punches = [];

  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);

  assert.equal(result, null);
  assert.equal(state.upsertCalls.length, 0);
  assert.equal(state.transactions.length, 0);
});

// ── The day's own work shift and its rule (W9, W19); late after the grace time (W8) ──

const NINE_TO_FIVE = { id: 'ws-day', name: 'Day 9-5', ...SHIFT_CONFIG };
const SIX_TO_TWO = { id: 'ws-early', name: 'Early 6-2', startHour: 6, startMin: 0, endHour: 14, endMin: 0, graceMinutes: 10, breaks: [] };
const NINE_TO_FIVE_RULE = {
  workShiftId: 'ws-day', name: 'Day 9-5', startHour: 9, startMin: 0, endHour: 17, endMin: 0, graceMinutes: 10,
  autoDeductBreaks: true, breaks: [{ name: 'Lunch', startHour: 13, startMin: 0, durationMins: 30 }],
  overtimeAfterMins: 60 // the hospital's overtime minimum is part of the day's rule (W15)
};
const markedBySupervisor = (more) => ({
  id: 'attendance-1', status: 'PRESENT', halfDayType: null, source: 'supervisor', markedBy: { role: 'SUPERVISOR' }, ...more
});

// The stub answers every work shift look-up with state.shift; these tests need two shifts.
function shiftsById(map) {
  const original = fakePrisma.workShift.findUnique;
  fakePrisma.workShift.findUnique = async ({ where }) => map[where.id] || null;
  return () => { fakePrisma.workShift.findUnique = original; };
}

test('the work shift picked for the day decides the hours, not the one the worker is assigned to', async (t) => {
  t.after(shiftsById({ 'ws-day': NINE_TO_FIVE, 'ws-early': SIX_TO_TWO }));
  // The supervisor picked Day 9-5 for today; the worker's own assignment is Early 6-2.
  state.existingAttendance = markedBySupervisor({ workShiftId: 'ws-day' });

  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, 'ws-early');

  const { update } = state.upsertCalls[0];
  assert.equal(update.expectedWorkMins, 450, 'judged by Day 9-5');
  assert.equal(update.lateByMins, 0, 'on time for 09:00, not three hours late for 06:00');
  assert.equal(update.workShiftId, 'ws-day', 'the day keeps the work shift picked for it');
});

test('a day keeps the rule it was first judged by when the work shift is edited later', async (t) => {
  const live = { ...NINE_TO_FIVE };
  t.after(shiftsById({ 'ws-day': live }));
  state.existingAttendance = markedBySupervisor({ workShiftId: 'ws-day' });

  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, 'ws-day');
  assert.deepEqual(state.upsertCalls[0].update.shiftRule, NINE_TO_FIVE_RULE, 'the rule is copied onto the day');

  // Later the admin moves the work shift to 10-6; a correction refigures the old day.
  Object.assign(live, { startHour: 10, endHour: 18 });
  state.existingAttendance.shiftRule = NINE_TO_FIVE_RULE;
  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, 'ws-day');

  const { update } = state.upsertCalls[1];
  assert.deepEqual(metrics(update), FULL_DAY_SEMI, 'still judged by 9-5');
  assert.deepEqual(update.shiftRule, NINE_TO_FIVE_RULE);
});

test('picking another work shift for the day takes that work shift\'s rule', async (t) => {
  t.after(shiftsById({ 'ws-day': NINE_TO_FIVE, 'ws-early': SIX_TO_TWO }));
  state.existingAttendance = markedBySupervisor({ workShiftId: 'ws-early', shiftRule: NINE_TO_FIVE_RULE });
  state.punches = [punch('IN', '06:00'), punch('OUT', '14:00')];

  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, 'ws-day');

  const { update } = state.upsertCalls[0];
  assert.equal(update.expectedWorkMins, 480, 'judged by Early 6-2');
  assert.equal(update.lateByMins, 0);
  assert.equal(update.shiftRule.workShiftId, 'ws-early');
  assert.equal(update.shiftRule.name, 'Early 6-2');
});

test('late counts only after the grace time', async () => {
  state.punches = [punch('IN', '09:10'), punch('OUT', '17:00')];
  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);
  assert.equal(state.upsertCalls[0].create.lateByMins, 0, '10 minutes after 09:00 with 10 minutes of grace is not late');

  state.punches = [punch('IN', '09:11'), punch('OUT', '17:00')];
  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);
  assert.equal(state.upsertCalls[1].create.lateByMins, 11, 'past the grace time the full minutes count');
});

// ── Breaks that are part of the paid day (work shift form: "part of the paid day"; W18) ──
// A 9-5 work shift whose lunch is part of the paid day: the day is worth 8 hours, so the
// target it is compared with must be 8 hours too. The break is still planned (so work can be
// covered); it is only not taken off.
function semiDay(inAt, outAt, autoDeductBreaks) {
  state.punches = [punch('IN', inAt), punch('OUT', outAt)];
  state.shift = { ...SHIFT_CONFIG, autoDeductBreaks };
  state.upsertCalls = [];
  return recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null).then(() => {
    const m = metrics(state.upsertCalls[0].create);
    return [m.totalWorkMins, m.expectedWorkMins, m.shortfallMins];
  });
}

test('breaks part of the paid day: 9:00-5:00 is 8 hours against an 8-hour target', async () => {
  assert.deepEqual(await semiDay('09:00', '17:00', false), [480, 480, 0]);
});

test('breaks part of the paid day: 9:30-5:00 is 30 minutes short, 9:30-5:30 makes it up', async () => {
  assert.deepEqual(await semiDay('09:30', '17:00', false), [450, 480, 30]);
  assert.deepEqual(await semiDay('09:30', '17:30', false), [480, 480, 0]);
});

test('unpaid breaks (unchanged): the same days against a 7½-hour target', async () => {
  assert.deepEqual(await semiDay('09:00', '17:00', true), [450, 450, 0]);
  assert.deepEqual(await semiDay('09:30', '17:00', true), [420, 450, 30]);
  assert.deepEqual(await semiDay('09:30', '17:30', true), [450, 450, 0]);
});

test('advanced mode (unchanged): breaks are measured from the Break buttons, the target has them taken off', async () => {
  state.org.attendanceMode = 'advanced';
  assert.deepEqual(await semiDay('09:00', '17:00', false), [480, 450, 0]);
});

// ── Overtime (owner decision 2026-12-30, W15) ──
// Time after the work shift's end that is beyond a full day, counted in full once it reaches
// the hospital's minimum (setting "Overtime counts after": 1 hour unless the hospital changes
// it). Coming early, or making up a late start, is not overtime. The real times are always kept.
// 9-5 work shift, 10 minutes of grace, breaks part of the paid day (an 8-hour day).
fakePrisma.orgSetting = { findMany: async () => state.settings || [] };

async function workDay(inAt, outAt, { overtimeAfter, unpaidBreaks = false } = {}) {
  state.punches = [punch('IN', inAt), punch('OUT', outAt)];
  state.shift = { ...SHIFT_CONFIG, autoDeductBreaks: unpaidBreaks };
  state.settings = overtimeAfter === undefined ? [] : [{ key: 'attendance.overtimeAfter', value: String(overtimeAfter) }];
  state.upsertCalls = [];
  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);
  const m = state.upsertCalls[0].create;
  return [m.totalWorkMins, m.lateByMins, m.shortfallMins, m.overtimeMins];
}

test('overtime needs an hour past the shift\'s end, then all of it counts', async () => {
  assert.deepEqual(await workDay('09:00', '17:30'), [510, 0, 0, 0], '5:30: none');
  assert.deepEqual(await workDay('09:00', '18:00'), [540, 0, 0, 60], '6:00: 1 hour');
  assert.deepEqual(await workDay('09:00', '18:45'), [585, 0, 0, 105], '6:45: 1 hour 45 minutes');
});

test('coming early is recorded but is not overtime', async () => {
  assert.deepEqual(await workDay('08:00', '16:00'), [480, 0, 0, 0], '8-4 is a full 8-hour day');
  assert.deepEqual(await workDay('08:00', '17:00'), [540, 0, 0, 0], '8-5: the early hour is not overtime');
  assert.deepEqual(await workDay('08:00', '18:00'), [600, 0, 0, 60], '8-6: only the hour after the shift');
  assert.deepEqual(state.upsertCalls[0].create.firstIn, ist('08:00'), 'the real start is kept');
});

test('a late start is made up before overtime begins', async () => {
  assert.deepEqual(await workDay('10:00', '18:00'), [480, 60, 0, 0], '10-6: a full day, no overtime');
  assert.deepEqual(await workDay('10:00', '19:00'), [540, 60, 0, 60], '10-7: 1 hour');
  assert.deepEqual(await workDay('09:30', '18:00'), [510, 30, 0, 0], '9:30-6: only 30 minutes beyond a full day');
  assert.deepEqual(await workDay('09:30', '17:00'), [450, 30, 30, 0], '9:30-5: 30 minutes short');
});

test('within the grace time is on time: not short, and overtime as if on time', async () => {
  assert.deepEqual(await workDay('09:05', '17:00'), [475, 0, 0, 0]);
  assert.deepEqual(await workDay('09:05', '18:00'), [535, 0, 0, 60]);
});

test('each hospital sets its own minimum', async () => {
  assert.deepEqual(await workDay('09:00', '17:10', { overtimeAfter: 0 }), [490, 0, 0, 10], 'any time after the shift');
  assert.deepEqual(await workDay('09:00', '17:20', { overtimeAfter: 30 }), [500, 0, 0, 0]);
  assert.deepEqual(await workDay('09:00', '17:30', { overtimeAfter: 30 }), [510, 0, 0, 30]);
  assert.deepEqual(await workDay('09:00', '18:45', { overtimeAfter: 120 }), [585, 0, 0, 0]);
});

test('unpaid breaks: the cut break is neither work nor overtime', async () => {
  assert.deepEqual(await workDay('09:00', '18:00', { unpaidBreaks: true }), [510, 0, 0, 60]);
  assert.deepEqual(await workDay('09:00', '17:00', { unpaidBreaks: true }), [450, 0, 0, 0]);
});

test('a day keeps the overtime minimum it was first judged by', async () => {
  state.punches = [punch('IN', '09:00'), punch('OUT', '17:30')];
  state.shift = { ...SHIFT_CONFIG, autoDeductBreaks: false };
  state.settings = [{ key: 'attendance.overtimeAfter', value: '0' }]; // the hospital later lowers it
  state.existingAttendance = markedBySupervisor({ shiftRule: { ...NINE_TO_FIVE_RULE, workShiftId: null, bucket: SHIFT, autoDeductBreaks: false, overtimeAfterMins: 60 } });
  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);
  assert.equal(state.upsertCalls[0].update.overtimeMins, 0);
  assert.equal(state.upsertCalls[0].update.shiftRule.overtimeAfterMins, 60);
});

// Review finding (30 Dec): with no work shift at all, the day is judged by its cleaning round's
// times, and that copy must not be reused when the admin moves the day to another round.
test('a rule copied from one cleaning round is not reused for a day moved to another round', async () => {
  const morning = { workShiftId: null, name: null, startHour: 6, startMin: 0, endHour: 14, endMin: 0, graceMinutes: 10, autoDeductBreaks: true, breaks: [], overtimeAfterMins: 60, bucket: 'MORNING' };
  state.existingAttendance = markedBySupervisor({ shiftRule: morning });
  state.shift = { ...SHIFT_CONFIG }; // the round the day now belongs to: 9-5
  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, 'GENERAL', ACTOR_ID, null);
  const { update } = state.upsertCalls[0];
  assert.equal(update.lateByMins, 0, 'judged by the new round (9:00), not three hours late for 06:00');
  assert.deepEqual([update.shiftRule.startHour, update.shiftRule.bucket], [9, 'GENERAL']);

  // The same round again: the copy is kept (an edit of the round's times does not re-judge it).
  state.existingAttendance = markedBySupervisor({ shiftRule: update.shiftRule });
  state.shift = { ...SHIFT_CONFIG, startHour: 10 };
  state.upsertCalls = [];
  await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, 'GENERAL', ACTOR_ID, null);
  assert.equal(state.upsertCalls[0].update.shiftRule.startHour, 9);
});

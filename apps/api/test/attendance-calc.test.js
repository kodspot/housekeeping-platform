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

const { recalculateAndPersist } = require('../src/services/attendance-calc');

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

test('automatic path: supervisor-marked status is recalculated from punches', async () => {
  state.existingAttendance = {
    id: 'attendance-1', status: 'PRESENT', halfDayType: null, source: 'supervisor',
    markedBy: { role: 'SUPERVISOR' }
  };
  state.punches = [punch('IN', '09:00'), punch('OUT', '13:00')];

  const result = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null);

  assert.equal(result.preservedManualAdminStatus, false);
  const { update } = state.upsertCalls[0];
  assert.equal(update.status, 'HALF_DAY');
  assert.equal(update.source, 'auto');
  assert.equal(update.halfDayType, null);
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

// ── Breaks included in the shift ("Auto-deduct breaks" off; owner review 2026-12-30) ──
// A 9–5 work shift whose lunch is part of the paid day: the day is worth 8 hours, so the
// target it is compared with must be 8 hours too. The break is still configured (so work
// can be covered); it is only not taken off.
function semiDay(inAt, outAt, autoDeductBreaks) {
  state.punches = [punch('IN', inAt), punch('OUT', outAt)];
  state.shift = { ...SHIFT_CONFIG, autoDeductBreaks };
  return recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, null).then(() => {
    const m = metrics(state.upsertCalls[0].create);
    return [m.totalWorkMins, m.expectedWorkMins, m.shortfallMins, m.overtimeMins];
  });
}

test('breaks included, 9:00–5:00: 8 hours against an 8-hour target, no overtime', async () => {
  assert.deepEqual(await semiDay('09:00', '17:00', false), [480, 480, 0, 0]);
});

test('breaks included, 9:00–5:30: 30 minutes of overtime, not 60', async () => {
  assert.deepEqual(await semiDay('09:00', '17:30', false), [510, 480, 0, 30]);
});

test('breaks included, 9:30–5:00: 30 minutes short', async () => {
  assert.deepEqual(await semiDay('09:30', '17:00', false), [450, 480, 30, 0]);
});

test('breaks included, 9:30–5:30: the late start is made up, no overtime', async () => {
  assert.deepEqual(await semiDay('09:30', '17:30', false), [480, 480, 0, 0]);
});

test('lunch deducted (unchanged): the same four days against a 7½-hour target', async () => {
  assert.deepEqual(await semiDay('09:00', '17:00', true), [450, 450, 0, 0]);
  state.upsertCalls = [];
  assert.deepEqual(await semiDay('09:30', '17:00', true), [420, 450, 30, 0]);
  state.upsertCalls = [];
  assert.deepEqual(await semiDay('09:30', '17:30', true), [450, 450, 0, 0]);
  state.upsertCalls = [];
  assert.deepEqual(await semiDay('09:00', '17:30', true), [480, 450, 0, 30]);
});

'use strict';

// Bug N1: in an overnight work shift (22:00-06:00) a break after midnight (02:00) was placed on
// the shift's first calendar day, before the shift began, so it was never deducted: 30 minutes
// of false overtime every night. Prisma is replaced with an in-memory stub (no database).
// Run from apps/api: npm test

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const ORG_ID = 'org-1';
const WORKER_ID = 'worker-1';
const ACTOR_ID = 'user-1';
const DATE = '2026-10-19'; // the night of 19 → 20 Oct 2026 (India time)
const SHIFT = 'GENERAL';

// India wall-clock time → UTC Date; nextDay = the calendar day after DATE
function ist(hhmm, nextDay) {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, nextDay ? 20 : 19, h, m) - 330 * 60000);
}

const NIGHT = {
  startHour: 22, startMin: 0, endHour: 6, endMin: 0, graceMinutes: 10,
  breaks: [{ name: 'Meal', startHour: 2, startMin: 0, durationMins: 30 }]
};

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
  orgSetting: { findMany: async () => [] }, // hospital settings (overtime minimum): none saved, the default applies
  attendance: {
    findUnique: async () => null,
    upsert: async (args) => ({ id: 'attendance-1', ...args.create })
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

const {
  recalculateAndPersist,
  breakToAbsoluteTimes,
  shiftToAbsoluteTimes
} = require('../src/services/attendance-calc');

beforeEach(() => {
  state.org = { attendanceMode: 'semi', presentThreshold: 0.75, halfDayThreshold: 0.40 };
  state.shift = { ...NIGHT };
  state.punches = [
    { punchType: 'IN', punchTime: ist('22:00'), note: null },
    { punchType: 'OUT', punchTime: ist('06:00', true), note: null }
  ];
  state.transactions = [];
});

test('N1: a 02:00 break in a 22:00-06:00 shift is deducted, no false overtime (semi mode)', async () => {
  const { summary } = await recalculateAndPersist(ORG_ID, WORKER_ID, DATE, SHIFT, ACTOR_ID, 'ws-night');

  assert.deepEqual({
    totalWorkMins: summary.totalWorkMins,
    totalBreakMins: summary.totalBreakMins,
    expectedWorkMins: summary.expectedWorkMins,
    overtimeMins: summary.overtimeMins,
    shortfallMins: summary.shortfallMins,
    lateByMins: summary.lateByMins,
    earlyByMins: summary.earlyByMins
  }, {
    totalWorkMins: 450,
    totalBreakMins: 30,
    expectedWorkMins: 450,
    overtimeMins: 0,
    shortfallMins: 0,
    lateByMins: 0,
    earlyByMins: 0
  });

  // The automatic break punches sit at 02:00-02:30 on the morning after, filed under the night's own date
  const ins = state.transactions[0][1];
  assert.ok(ins, 'automatic break punches are created');
  assert.deepEqual(
    ins.args.data.map(p => [p.punchType, p.punchTime.toISOString(), p.date.toISOString().slice(0, 10), p.note]),
    [
      ['OUT', ist('02:00', true).toISOString(), DATE, 'Meal'],
      ['IN', ist('02:30', true).toISOString(), DATE, 'Meal']
    ]
  );
});

test('N1: in a night shift, breaks before midnight stay on the first day, breaks after it move to the next', () => {
  const night = shiftToAbsoluteTimes(NIGHT, DATE);
  const at = (h, m) => breakToAbsoluteTimes({ name: 'B', startHour: h, startMin: m, durationMins: 15 }, DATE, night).start.toISOString();
  assert.equal(at(22, 0), ist('22:00').toISOString());
  assert.equal(at(23, 30), ist('23:30').toISOString());
  assert.equal(at(0, 0), ist('00:00', true).toISOString());
  assert.equal(at(2, 0), ist('02:00', true).toISOString());
  assert.equal(at(5, 45), ist('05:45', true).toISOString());
});

test('N1: day shifts are unchanged: every break time lands where it did before', () => {
  const dayShifts = [
    { startHour: 9, startMin: 0, endHour: 17, endMin: 0 },
    { startHour: 6, startMin: 0, endHour: 14, endMin: 0 },
    { startHour: 14, startMin: 0, endHour: 22, endMin: 0 },
    { startHour: 0, startMin: 0, endHour: 8, endMin: 0 },
    { startHour: 15, startMin: 30, endHour: 23, endMin: 59 }
  ];
  for (const shift of dayShifts) {
    const times = shiftToAbsoluteTimes(shift, DATE);
    for (let mins = 0; mins < 24 * 60; mins += 15) {
      const brk = { name: 'B', startHour: Math.floor(mins / 60), startMin: mins % 60, durationMins: 30 };
      assert.deepEqual(breakToAbsoluteTimes(brk, DATE, times), breakToAbsoluteTimes(brk, DATE),
        `shift ${shift.startHour}:${shift.startMin} break ${brk.startHour}:${brk.startMin}`);
    }
  }
});

'use strict';

// Cleaning ROUND times (Shift enum + ShiftConfig), not employee work shifts (WorkShift).
// Hours are India time. A hospital's saved ShiftConfig rows replace these defaults.
const DEFAULT_ROUND_TIMES = Object.freeze({
  MORNING:   Object.freeze({ startHour: 6, startMin: 0, endHour: 14, endMin: 0 }),
  AFTERNOON: Object.freeze({ startHour: 14, startMin: 0, endHour: 18, endMin: 0 }),
  EVENING:   Object.freeze({ startHour: 18, startMin: 0, endHour: 22, endMin: 0 }),
  NIGHT:     Object.freeze({ startHour: 22, startMin: 0, endHour: 6, endMin: 0 }),
  GENERAL:   Object.freeze({ startHour: 0, startMin: 0, endHour: 0, endMin: 0 })
});

// The defaults with the hospital's saved rows (prisma.shiftConfig.findMany) laid over them.
function roundTimes(rows) {
  const times = { ...DEFAULT_ROUND_TIMES };
  for (const r of rows) {
    times[r.shift] = { startHour: r.startHour, startMin: r.startMin, endHour: r.endHour, endMin: r.endMin };
  }
  return times;
}

module.exports = { DEFAULT_ROUND_TIMES, roundTimes };

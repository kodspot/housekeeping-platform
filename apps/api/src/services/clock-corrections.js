'use strict';

// A wrong start or finish time of a day, corrected on the person's card (owner 31 Dec 2026).
// The clock-in or clock-out itself is changed and the day is figured again; the old time, the
// new one, who, when and why stay in the audit log, and the day's list shows them.
const { prisma } = require('../lib/prisma');
const { auditInTransaction } = require('../lib/audit');
const { recalculateAndPersist } = require('./attendance-calc');

const ACTION = 'attendance_times_corrected';
const problem = (status, error) => Object.assign(new Error(error), { statusCode: status, answer: true });

// attendance: the day's row (this hospital's, checked by the caller). start, finish: Date, or null
// when that one stays. breakNames: a clock-out with such a note is a break, not the finish.
async function correctTimes({ attendance: a, start, finish, reason, ctx, byAdmin, breakNames }) {
  const where = { orgId: a.orgId, workerId: a.workerId, date: a.date, shift: a.shift, isAutoBreak: false };
  let onBreak = false;
  await prisma.$transaction(async (tx) => {
    const punches = await tx.timePunch.findMany({ where, orderBy: { punchTime: 'asc' }, select: { id: true, punchType: true, punchTime: true, note: true, source: true } });
    if (!byAdmin && punches.some(p => p.source === 'admin')) throw problem(403, 'The admin set these times. Ask the admin to change them.');
    const first = punches.find(p => p.punchType === 'IN');
    // The clock-outs that end the day so far. A break that is still running is one too, but no finish.
    // Of a clock-out sent twice the first counts, as in the calculation of the hours.
    const lastIn = punches.map(p => p.punchType).lastIndexOf('IN');
    const ending = punches.slice(lastIn + 1);
    onBreak = ending.some(p => p.note && (breakNames.has(p.note) || /^(Tea|Lunch) Break/.test(p.note)));
    if (onBreak && finish) throw problem(400, 'The last break of this day was not ended. End the break first, or ask the admin to correct this day.');
    const [out = null, ...twice] = onBreak ? [] : ending;
    const oldValue = { start: first ? first.punchTime : null, finish: out ? out.punchTime : null };
    const newStart = start || oldValue.start, newFinish = finish || oldValue.finish;
    if (!newStart) throw problem(400, 'Enter the start time too');
    if (newFinish && newFinish <= newStart) throw problem(400, 'The finish must be after the start');
    // Breaks and other clock times between the two stay between them.
    const between = punches.filter(p => p !== first && p !== out && !twice.includes(p));
    if (between.some(p => p.punchTime <= newStart || (newFinish && p.punchTime >= newFinish))) throw problem(400, 'There is a break or another clock time outside these times. Ask the admin to correct this day.');

    const base = { orgId: a.orgId, workerId: a.workerId, date: a.date, shift: a.shift, workShiftId: a.workShiftId, source: byAdmin ? 'admin' : 'supervisor', markedById: ctx.actorId };
    const put = async (punch, punchType, punchTime, note) => (punch
      ? tx.timePunch.update({ where: { id: punch.id }, data: { punchTime } })
      : tx.timePunch.create({ data: { ...base, punchType, punchTime, note } }));
    if (start) await put(first, 'IN', start, 'Start time entered: ' + reason);
    if (finish) await put(out, 'OUT', finish, 'Finish entered later: ' + reason);
    if (finish && twice.length) {
      await tx.timePunch.deleteMany({ where: { orgId: a.orgId, id: { in: twice.map(p => p.id) } } });
      oldValue.alsoClockedOut = twice.map(p => p.punchTime); // stays readable in the audit log
    }
    if (start) await tx.attendance.update({ where: { id: a.id }, data: { firstIn: start } });
    await auditInTransaction(tx, { ...ctx, action: ACTION, entityType: 'Attendance', entityId: a.id, oldValue, newValue: { workerId: a.workerId, date: a.date.toISOString().slice(0, 10), start: newStart, finish: newFinish, editReason: reason } });
  });
  // The hours need a finish: a real one, or the end of the work shift when the day was closed without one.
  // During a break the day is still running: ending the break figures it.
  const done = !onBreak && (finish || a.finishAssumed || await prisma.timePunch.count({ where: { ...where, punchType: 'OUT' } }));
  return done ? recalculateAndPersist(a.orgId, a.workerId, a.date.toISOString().slice(0, 10), a.shift, ctx.actorId, a.workShiftId) : null;
}

// The latest correction of each of these days: { attendanceId: { by, at, reason, start, finish } }
// (start, finish: the times before the first correction, so the list can say "was 9:00 AM").
async function correctionsOf(orgId, attendanceIds) {
  if (!attendanceIds.length) return {};
  const rows = await prisma.auditLog.findMany({ where: { orgId, action: ACTION, entityId: { in: attendanceIds } }, orderBy: { createdAt: 'asc' }, select: { entityId: true, actorId: true, createdAt: true, oldValue: true, newValue: true } });
  const names = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.actorId).filter(Boolean))] } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  const out = {};
  for (const r of rows) {
    const was = out[r.entityId] ? out[r.entityId].was : r.oldValue;
    out[r.entityId] = { by: names.get(r.actorId) || null, at: r.createdAt, reason: r.newValue.editReason, was };
  }
  return out;
}

module.exports = { correctTimes, correctionsOf };

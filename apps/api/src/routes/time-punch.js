'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { recalculateAndPersist, resolveWorkerShift, markSuggestion, dayShiftEnd, closeOpenDays, LIVE_CLOCK_OUT_HOURS } = require('../services/attendance-calc');
const { IST_OFFSET_MS } = require('../services/attendance-calendar');
const { keepsClockTimes } = require('../services/settings');
const { correctTimes } = require('../services/clock-corrections');
const { auditCtx } = require('../lib/audit');

const VALID_SHIFTS = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function getISTDateStr() {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

// Break names a hospital may use: those in its work shifts, plus the two the page offers when none are set up.
async function orgBreakNames(orgId) {
  const names = new Set(['Tea Break', 'Lunch Break']);
  const shifts = await prisma.workShift.findMany({ where: { orgId }, select: { breaks: true } });
  for (const s of shifts) {
    if (Array.isArray(s.breaks)) for (const b of s.breaks) if (b && typeof b.name === 'string') names.add(b.name);
  }
  return names;
}

// When each person's work shift of that day ends: { workerId: ISO time }.
async function shiftEnds(orgId, dateStr, shift, workers) {
  const out = {};
  for (const w of workers) {
    const end = await dayShiftEnd(orgId, w.id, dateStr, shift, w.workShiftId || null);
    if (end) out[w.id] = end.toISOString();
  }
  return out;
}

// Clock times must be real (owner 2026-12-30; bug A1). A stated time is not in the future and
// belongs to the attendance day. A clock-out pressed "now" long after the day's work shift
// ended is not the finish (the next morning it recorded a 25-hour day): the finish time is
// asked for. Gives null, or the answer to send. workers: [{ id, workShiftId }].
async function clockTimeProblem({ orgId, dateStr, shift, punchType, punchTime, workers }) {
  const now = Date.now();
  if (punchTime) {
    const dayStart = new Date(dateStr + 'T00:00:00Z').getTime() - IST_OFFSET_MS; // midnight in India
    if (punchTime.getTime() > now + 60000) return { error: 'A clock time cannot be in the future' };
    if (punchTime.getTime() < dayStart || punchTime.getTime() >= dayStart + 48 * 3600000) return { error: 'The clock time must belong to the attendance day' };
    return null;
  }
  if (punchType !== 'OUT') return null;
  const ends = await shiftEnds(orgId, dateStr, shift, workers);
  const longAgo = Object.values(ends).find((end) => now > Date.parse(end) + LIVE_CLOCK_OUT_HOURS * 3600000);
  if (!longAgo) return null;
  return { error: 'This work shift ended more than ' + LIVE_CLOCK_OUT_HOURS + ' hours ago. Enter the time they finished.', code: 'FINISH_TIME_NEEDED', shiftEnd: longAgo, shiftEnds: ends };
}

// A clock-in shows on the day's attendance at once ("at work since"); the hours come with the
// clock-out. Earlier days this person left without a clock-out are closed as "finish assumed".
// Only where the hospital keeps clock times (setting 'attendance.clockTimes').
async function afterClockIn(fastify, { orgId, workerIds, dateObj, dateStr, shift, punchTime, actorId }) {
  try {
    if (!(await keepsClockTimes(orgId))) return;
    await prisma.attendance.updateMany({ where: { orgId, workerId: { in: workerIds }, date: dateObj, shift, firstIn: null }, data: { firstIn: punchTime } });
    await closeOpenDays(orgId, workerIds, dateStr, actorId);
  } catch (err) {
    fastify.log.error({ err, workerIds, date: dateStr, shift }, 'after clock-in: first-in or closing earlier days failed');
  }
}

async function timePunchRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN', 'SUPERVISOR'));

  // ── Bulk punch IN or OUT for multiple workers ──
  fastify.post('/time-punch/bulk', async (request, reply) => {
    const orgId = request.user.orgId;

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { attendanceMode: true }
    });
    if (!org || (org.attendanceMode !== 'semi' && org.attendanceMode !== 'advanced')) {
      return reply.code(400).send({ error: 'Time punching requires semi or advanced attendance mode' });
    }

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      punchType: z.enum(['IN', 'OUT']),
      workerIds: z.array(z.string().uuid()).min(1).max(200).transform(ids => [...new Set(ids)]),
      punchTime: z.string().datetime().optional(), // ISO 8601 — defaults to now
      note: z.string().max(500).optional()
    });

    const data = schema.parse(request.body);

    if (!isValidDateStr(data.date)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    // Only allow today or yesterday for non-admins
    const dateObj = new Date(data.date + 'T00:00:00Z');
    const today = new Date(getISTDateStr() + 'T00:00:00Z'); // today in India (UTC midnight is still yesterday until 05:30 IST)
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (request.user.role !== 'ADMIN' && dateObj < yesterday) {
      return reply.code(400).send({ error: 'Supervisors can only punch for today or yesterday' });
    }

    // Validate all workers belong to org and are active
    let workers;
    try {
      workers = await prisma.worker.findMany({
        where: { id: { in: data.workerIds }, orgId, isActive: true },
        select: { id: true, workShiftId: true }
      });
    } catch {
      workers = (await prisma.worker.findMany({
        where: { id: { in: data.workerIds }, orgId, isActive: true },
        select: { id: true }
      })).map(w => ({ ...w, workShiftId: null }));
    }
    const validIds = new Set(workers.map(w => w.id));
    const workerShiftMap = {};
    for (const w of workers) workerShiftMap[w.id] = w.workShiftId;
    if (validIds.size !== new Set(data.workerIds).size) {
      return reply.code(400).send({ error: 'One or more workers not found or inactive' });
    }

    // Check for leave conflicts
    const leaveRecords = await prisma.attendance.findMany({
      where: {
        orgId, date: dateObj, shift: data.shift,
        workerId: { in: data.workerIds },
        status: 'LEAVE'
      },
      select: { workerId: true }
    });
    if (leaveRecords.length > 0) {
      const leaveWorkerIds = leaveRecords.map(r => r.workerId);
      return reply.code(400).send({
        error: `${leaveRecords.length} worker(s) are on leave for this date/shift`,
        leaveWorkerIds
      });
    }

    const problem = await clockTimeProblem({ orgId, dateStr: data.date, shift: data.shift, punchType: data.punchType, punchTime: data.punchTime ? new Date(data.punchTime) : null, workers });
    if (problem) return reply.code(400).send(problem);

    const punchTime = data.punchTime ? new Date(data.punchTime) : new Date();
    const source = request.user.role === 'SUPERVISOR' ? 'supervisor' : 'admin';

    // Create punches in transaction
    const punches = await prisma.$transaction(
      data.workerIds.map(workerId => {
        const punchData = {
            orgId,
            workerId,
            punchTime,
            punchType: data.punchType,
            date: dateObj,
            shift: data.shift,
            source,
            markedById: request.user.id,
            note: data.note?.trim() || null
        };
        if (workerShiftMap[workerId]) punchData.workShiftId = workerShiftMap[workerId];
        return prisma.timePunch.create({ data: punchData });
      })
    );

    if (data.punchType === 'IN') await afterClockIn(fastify, { orgId, workerIds: data.workerIds, dateObj, dateStr: data.date, shift: data.shift, punchTime, actorId: request.user.id });

    // Auto-recalculate for OUT punches (summary needs both IN and OUT)
    const recalcResults = [];
    const markSuggestions = []; // Present with short hours: the page asks "Present or Half day?"
    if (data.punchType === 'OUT') {
      for (const workerId of data.workerIds) {
        try {
          const result = await recalculateAndPersist(orgId, workerId, data.date, data.shift, request.user.id, workerShiftMap[workerId] || null);
          if (result) recalcResults.push(result.attendance);
          const ask = markSuggestion(result);
          if (ask) markSuggestions.push({ workerId, ...ask });
        } catch (recalcErr) {
          fastify.log.error({ err: recalcErr, workerId, date: data.date, shift: data.shift }, 'recalculateAndPersist failed');
        }
      }
    }

    // Audit log
    prisma.auditLog.create({
      data: {
        orgId,
        actorType: request.user.role === 'ADMIN' ? 'admin' : 'supervisor',
        actorId: request.user.id,
        action: 'time_punch_bulk',
        entityType: 'TimePunch',
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        newValue: {
          date: data.date, shift: data.shift, punchType: data.punchType,
          count: data.workerIds.length
        }
      }
    }).catch(() => {});

    return {
      success: true,
      punchCount: punches.length,
      punchType: data.punchType,
      recalculated: recalcResults.length,
      markSuggestions
    };
  });

  // ── Single punch (for self-service or individual marking) ──
  fastify.post('/time-punch', async (request, reply) => {
    const orgId = request.user.orgId;

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { attendanceMode: true }
    });
    if (!org || (org.attendanceMode !== 'semi' && org.attendanceMode !== 'advanced')) {
      return reply.code(400).send({ error: 'Time punching requires semi or advanced attendance mode' });
    }

    const schema = z.object({
      workerId: z.string().uuid(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      shift: z.enum(VALID_SHIFTS).optional(),
      punchType: z.enum(['IN', 'OUT']),
      punchTime: z.string().datetime().optional(),
      note: z.string().max(500).optional()
    });

    const data = schema.parse(request.body);
    const dateStr = data.date || getISTDateStr();

    if (!isValidDateStr(dateStr)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    // Only today or yesterday for supervisors, as for several workers at once (bug A1)
    if (request.user.role !== 'ADMIN') {
      const yesterday = new Date(getISTDateStr() + 'T00:00:00Z');
      yesterday.setDate(yesterday.getDate() - 1);
      if (new Date(dateStr + 'T00:00:00Z') < yesterday) {
        return reply.code(400).send({ error: 'Supervisors can only punch for today or yesterday' });
      }
    }

    // Validate worker
    const worker = await prisma.worker.findFirst({
      where: { id: data.workerId, orgId, isActive: true },
      select: { id: true, name: true, employeeId: true, defaultShift: true }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found or inactive' });
    // Safely resolve workShiftId
    let workerShiftId = null;
    try {
      const ws = await prisma.worker.findUnique({ where: { id: data.workerId }, select: { workShiftId: true } });
      workerShiftId = ws?.workShiftId || null;
    } catch { /* migration not applied */ }

    // Resolve shift if not provided
    const dateObj = new Date(dateStr + 'T00:00:00Z');
    const shift = data.shift || await resolveWorkerShift(orgId, data.workerId, dateObj);

    // Check leave conflict
    const leaveRecord = await prisma.attendance.findFirst({
      where: { orgId, workerId: data.workerId, date: dateObj, shift, status: 'LEAVE' }
    });
    if (leaveRecord) {
      return reply.code(400).send({ error: 'Worker is on leave for this date/shift' });
    }

    const problem = await clockTimeProblem({ orgId, dateStr, shift, punchType: data.punchType, punchTime: data.punchTime ? new Date(data.punchTime) : null, workers: [{ id: data.workerId, workShiftId: workerShiftId }] });
    if (problem) return reply.code(400).send(problem);

    const punchTime = data.punchTime ? new Date(data.punchTime) : new Date();

    // Guard against duplicate consecutive punches (e.g. from network retry)
    const lastPunch = await prisma.timePunch.findFirst({
      where: { orgId, workerId: data.workerId, date: dateObj, shift, isAutoBreak: false },
      orderBy: { punchTime: 'desc' },
      select: { punchType: true, punchTime: true }
    });
    if (lastPunch && lastPunch.punchType === data.punchType) {
      const secsSinceLast = (punchTime.getTime() - new Date(lastPunch.punchTime).getTime()) / 1000;
      if (secsSinceLast < 30) {
        return reply.code(409).send({ error: 'Duplicate ' + data.punchType + ' punch (already recorded ' + Math.round(secsSinceLast) + 's ago)' });
      }
    }

    const punchData = {
        orgId,
        workerId: data.workerId,
        punchTime,
        punchType: data.punchType,
        date: dateObj,
        shift,
        source: request.user.role === 'SUPERVISOR' ? 'supervisor' : 'admin',
        markedById: request.user.id,
        note: data.note?.trim() || null
    };
    if (workerShiftId) punchData.workShiftId = workerShiftId;

    const punch = await prisma.timePunch.create({ data: punchData });
    if (data.punchType === 'IN') await afterClockIn(fastify, { orgId, workerIds: [data.workerId], dateObj, dateStr, shift, punchTime, actorId: request.user.id });

    // Recalculate on OUT punch
    let recalcResult = null;
    if (data.punchType === 'OUT') {
      try {
        recalcResult = await recalculateAndPersist(orgId, data.workerId, dateStr, shift, request.user.id, workerShiftId);
      } catch (recalcErr) {
        fastify.log.error({ err: recalcErr, workerId: data.workerId, date: dateStr, shift }, 'recalculateAndPersist failed (single punch)');
      }
    }

    // Audit log
    prisma.auditLog.create({
      data: {
        orgId,
        actorType: request.user.role === 'ADMIN' ? 'admin' : 'supervisor',
        actorId: request.user.id,
        action: 'time_punch_single',
        entityType: 'TimePunch',
        entityId: punch.id,
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        newValue: { workerId: data.workerId, date: dateStr, shift, punchType: data.punchType }
      }
    }).catch(() => {});

    return {
      success: true,
      punch: { id: punch.id, punchType: punch.punchType, punchTime: punch.punchTime },
      attendance: recalcResult?.attendance || null,
      markSuggestion: markSuggestion(recalcResult) // Present with short hours: the page asks "Present or Half day?"
    };
  });

  // ── Get punches for a date/shift/worker ──
  fastify.get('/time-punch', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS).optional(),
      workerId: z.string().uuid().optional(),
      includeAutoBreaks: z.enum(['true', 'false']).optional()
    });

    const data = schema.parse(request.query);
    const dateObj = new Date(data.date + 'T00:00:00Z');
    const includeAuto = data.includeAutoBreaks === 'true';

    const where = { orgId, date: dateObj };
    if (data.shift) where.shift = data.shift;
    if (data.workerId) where.workerId = data.workerId;
    if (!includeAuto) where.isAutoBreak = false;

    const punches = await prisma.timePunch.findMany({
      where,
      include: {
        worker: { select: { id: true, name: true, employeeId: true, type: true } },
        markedBy: { select: { id: true, name: true } }
      },
      orderBy: [{ workerId: 'asc' }, { punchTime: 'asc' }]
    });

    return { punches, count: punches.length };
  });

  // ── Get current shift status: who's IN, who's OUT ──
  fastify.get('/time-punch/status', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      shift: z.enum(VALID_SHIFTS),
      rosterId: z.string().uuid().optional(),
      open: z.enum(['1']).optional() // only the people still clocked in (a short answer for phones)
    });

    const data = schema.parse(request.query);
    const dateStr = data.date || getISTDateStr();
    const dateObj = new Date(dateStr + 'T00:00:00Z');

    // Get all real punches for this shift
    const punches = await prisma.timePunch.findMany({
      where: { orgId, date: dateObj, shift: data.shift, isAutoBreak: false },
      select: { workerId: true, punchType: true, punchTime: true },
      orderBy: { punchTime: 'asc' }
    });

    // Determine current status per worker (last punch type)
    const workerStatus = {};
    for (const p of punches) {
      workerStatus[p.workerId] = {
        lastPunchType: p.punchType,
        lastPunchTime: p.punchTime,
        punchCount: (workerStatus[p.workerId]?.punchCount || 0) + 1
      };
    }

    // Get all active workers on this shift's roster
    const rosterWorkers = await prisma.dutyRosterWorker.findMany({
      where: data.rosterId
        ? { rosterId: data.rosterId, roster: { orgId, date: dateObj, shift: data.shift } }
        : { roster: { orgId, date: dateObj, shift: data.shift } },
      select: {
        worker: { select: { id: true, name: true, employeeId: true, type: true, defaultShift: true, workShiftId: true } }
      }
    });

    const workers = rosterWorkers.map(rw => {
      const ws = workerStatus[rw.worker.id];
      return {
        ...rw.worker,
        status: ws ? (ws.lastPunchType === 'IN' ? 'CLOCKED_IN' : 'CLOCKED_OUT') : 'NOT_PUNCHED',
        lastPunchTime: ws?.lastPunchTime || null,
        punchCount: ws?.punchCount || 0,
        nextAction: ws ? (ws.lastPunchType === 'IN' ? 'OUT' : 'IN') : 'IN'
      };
    });

    // The people still clocked in (open=1) are those whose clock-in the day shows. A photo's clock-in
    // on a day before the hospital kept clock times was never shown, so nobody is asked about it.
    const shown = data.open ? new Set((await prisma.attendance.findMany({
      where: { orgId, date: dateObj, shift: data.shift, firstIn: { not: null } }, select: { workerId: true }
    })).map(a => a.workerId)) : null;

    const openNow = data.open ? workers.filter(w => w.status === 'CLOCKED_IN' && shown.has(w.id)) : [];
    if (openNow.length) { // each one's own work shift of that day ended at its own time
      const ends = await shiftEnds(orgId, dateStr, data.shift, openNow);
      for (const w of openNow) w.shiftEnd = ends[w.id] || null;
    }

    const clockedIn = workers.filter(w => w.status === 'CLOCKED_IN').length;
    const clockedOut = workers.filter(w => w.status === 'CLOCKED_OUT').length;
    const notPunched = workers.filter(w => w.status === 'NOT_PUNCHED').length;

    return {
      date: dateStr,
      shift: data.shift,
      summary: { total: workers.length, clockedIn, clockedOut, notPunched },
      workers: data.open ? openNow : workers
    };
  });

  // ── Correct the start or finish time of a person's day, from their card (owner 31 Dec 2026) ──
  fastify.put('/attendance/:id/times', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const data = z.object({
      start: z.string().datetime().optional(),
      finish: z.string().datetime().optional(),
      reason: z.string().trim().min(3).max(300)
    }).parse(request.body);
    if (!data.start && !data.finish) return reply.code(400).send({ error: 'Enter a start or a finish time' });

    const attendance = await prisma.attendance.findFirst({ where: { id, orgId }, include: { markedBy: { select: { role: true } } } });
    if (!attendance) return reply.code(404).send({ error: 'Attendance not found' });
    if (!(await keepsClockTimes(orgId))) return reply.code(400).send({ error: 'This hospital does not keep start and finish times' });
    if (attendance.status !== 'PRESENT' && attendance.status !== 'HALF_DAY') return reply.code(400).send({ error: 'Only a day marked Present or Half day has a start and a finish' });

    const dateStr = attendance.date.toISOString().slice(0, 10);
    const byAdmin = request.user.role === 'ADMIN';
    if (!byAdmin) {
      if (attendance.date.getTime() < new Date(getISTDateStr() + 'T00:00:00Z').getTime() - 24 * 3600000) {
        return reply.code(400).send({ error: 'Supervisors can only correct times of today or yesterday' });
      }
      if (attendance.source === 'admin' && ['ADMIN', 'SUPER_ADMIN'].includes(attendance.markedBy?.role)) {
        return reply.code(403).send({ error: 'The admin set this day. Ask the admin to change it.' });
      }
    }
    const start = data.start ? new Date(data.start) : null, finish = data.finish ? new Date(data.finish) : null;
    for (const punchTime of [start, finish]) {
      const wrong = punchTime && await clockTimeProblem({ dateStr, punchTime });
      if (wrong) return reply.code(400).send(wrong);
    }
    try {
      const result = await correctTimes({ attendance, start, finish, reason: data.reason, ctx: auditCtx(request), byAdmin, breakNames: await orgBreakNames(orgId) });
      return { success: true, markSuggestion: markSuggestion(result) };
    } catch (err) {
      if (err.answer) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  // ── Admin: correct a punch time ──
  fastify.patch('/time-punch/:id', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can correct punches' });
    }

    const orgId = request.user.orgId;
    const { id } = request.params;

    const punch = await prisma.timePunch.findFirst({
      where: { id, orgId }
    });
    if (!punch) return reply.code(404).send({ error: 'Punch not found' });

    const schema = z.object({
      punchTime: z.string().datetime().optional(),
      punchType: z.enum(['IN', 'OUT']).optional(),
      note: z.string().max(500).optional()
    });

    const data = schema.parse(request.body);
    const updateData = {};
    if (data.punchTime) updateData.punchTime = new Date(data.punchTime);
    if (data.punchType) updateData.punchType = data.punchType;
    if (data.note !== undefined) updateData.note = data.note?.trim() || null;

    if (Object.keys(updateData).length === 0) {
      return reply.code(400).send({ error: 'Nothing to update' });
    }

    const updated = await prisma.timePunch.update({
      where: { id },
      data: updateData
    });

    // Recalculate daily summary after correction
    const dateStr = punch.date.toISOString().split('T')[0];
    let recalcResult = null;
    try {
      recalcResult = await recalculateAndPersist(orgId, punch.workerId, dateStr, punch.shift, request.user.id, punch.workShiftId || null);
    } catch (recalcErr) {
      fastify.log.error({ err: recalcErr, workerId: punch.workerId, date: dateStr, shift: punch.shift }, 'recalculateAndPersist failed (punch correction)');
    }

    // Audit
    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'time_punch_corrected',
        entityType: 'TimePunch',
        entityId: id,
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        newValue: { punchId: id, changes: updateData }
      }
    }).catch(() => {});

    return { success: true, punch: updated, attendance: recalcResult?.attendance || null };
  });

  // ── Admin: delete a punch ──
  fastify.delete('/time-punch/:id', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can delete punches' });
    }

    const orgId = request.user.orgId;
    const { id } = request.params;

    const punch = await prisma.timePunch.findFirst({
      where: { id, orgId, isAutoBreak: false }
    });
    if (!punch) return reply.code(404).send({ error: 'Punch not found' });

    // Safety: don't delete the only IN punch if OUT punches exist
    const dateStr = punch.date.toISOString().split('T')[0];
    if (punch.punchType === 'IN') {
      const otherPunches = await prisma.timePunch.findMany({
        where: {
          orgId, workerId: punch.workerId, date: punch.date, shift: punch.shift,
          isAutoBreak: false, id: { not: id }
        }
      });
      const hasOut = otherPunches.some(p => p.punchType === 'OUT');
      const otherIns = otherPunches.filter(p => p.punchType === 'IN');
      if (hasOut && otherIns.length === 0) {
        return reply.code(400).send({ error: 'Cannot delete the only IN punch when OUT punches exist' });
      }
    }

    await prisma.timePunch.delete({ where: { id } });

    // Recalculate
    let recalcResult = null;
    try {
      recalcResult = await recalculateAndPersist(orgId, punch.workerId, dateStr, punch.shift, request.user.id, punch.workShiftId || null);
    } catch (recalcErr) {
      fastify.log.error({ err: recalcErr, workerId: punch.workerId, date: dateStr, shift: punch.shift }, 'recalculateAndPersist failed (punch delete)');
    }

    // Audit
    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'time_punch_deleted',
        entityType: 'TimePunch',
        entityId: id,
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        newValue: { punchId: id, workerId: punch.workerId, punchType: punch.punchType }
      }
    }).catch(() => {});

    return { success: true, attendance: recalcResult?.attendance || null };
  });

  // ── Recalculate daily summary manually ──
  fastify.post('/time-punch/recalculate', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      workerId: z.string().uuid().optional() // If omitted, recalculate all workers for this shift
    });

    const data = schema.parse(request.body);

    if (!isValidDateStr(data.date)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    const dateObj = new Date(data.date + 'T00:00:00Z');

    if (data.workerId) {
      // The worker's work shift for the recalculation: this hospital's worker.
      const w = await prisma.worker.findFirst({ where: { id: data.workerId, orgId }, select: { workShiftId: true } });
      if (!w) return reply.code(404).send({ error: 'Worker not found' });
      const wsId = w.workShiftId || null;
      const result = await recalculateAndPersist(orgId, data.workerId, data.date, data.shift, request.user.id, wsId);
      return { success: true, recalculated: result ? 1 : 0 };
    }

    // Recalculate all workers who have punches for this date/shift
    const workerIds = await prisma.timePunch.findMany({
      where: { orgId, date: dateObj, shift: data.shift, isAutoBreak: false },
      select: { workerId: true },
      distinct: ['workerId']
    });

    // Get work shift assignments for all workers
    let wsMap = {};
    try {
      const workerShifts = await prisma.worker.findMany({
        where: { id: { in: workerIds.map(w => w.workerId) } },
        select: { id: true, workShiftId: true }
      });
      for (const w of workerShifts) wsMap[w.id] = w.workShiftId;
    } catch { /* migration not applied */ }

    let count = 0;
    for (const { workerId } of workerIds) {
      const result = await recalculateAndPersist(orgId, workerId, data.date, data.shift, request.user.id, wsMap[workerId] || null);
      if (result) count++;
    }

    // Audit log
    prisma.auditLog.create({
      data: {
        orgId,
        actorType: request.user.role === 'ADMIN' ? 'admin' : 'supervisor',
        actorId: request.user.id,
        action: 'time_punch_recalculate',
        entityType: 'TimePunch',
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        newValue: { date: data.date, shift: data.shift, recalculated: count }
      }
    }).catch(() => {});

    return { success: true, recalculated: count };
  });

  // ── Get break status for all workers on a date/shift ──
  fastify.get('/time-punch/break-status', async (request, reply) => {
    const orgId = request.user.orgId;
    const date = request.query.date || getISTDateStr();
    const shift = request.query.shift;
    const rosterId = request.query.rosterId;

    if (!shift || !VALID_SHIFTS.includes(shift)) {
      return reply.code(400).send({ error: 'shift query parameter is required' });
    }
    if (!isValidDateStr(date)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }
    if (rosterId && !/^[0-9a-fA-F-]{36}$/.test(String(rosterId))) {
      return reply.code(400).send({ error: 'Invalid rosterId' });
    }

    const dateObj = new Date(date + 'T00:00:00Z');

    let rosterWorkerSet = null;
    if (rosterId) {
      const rosterWorkers = await prisma.dutyRosterWorker.findMany({
        where: { rosterId, roster: { orgId, date: dateObj, shift } },
        select: { workerId: true }
      });
      rosterWorkerSet = new Set(rosterWorkers.map(rw => rw.workerId));
    }

    // Get all punches with break notes for this date/shift
    const punches = await prisma.timePunch.findMany({
      where: {
        orgId,
        date: dateObj,
        shift,
        isAutoBreak: false,
        note: { not: null }
      },
      orderBy: { punchTime: 'asc' },
      select: {
        workerId: true,
        punchType: true,
        punchTime: true,
        note: true
      }
    });

    // Filter to only break-related punches (note starts with "Tea Break" or "Lunch Break", or is one of the hospital's break names)
    const breakNames = await orgBreakNames(orgId);
    const breakPunches = punches.filter(p => p.note && (p.note.startsWith('Tea Break') || p.note.startsWith('Lunch Break') || breakNames.has(p.note)) && (!rosterWorkerSet || rosterWorkerSet.has(p.workerId)));

    // Group by worker
    const workerMap = {};
    for (const p of breakPunches) {
      if (!workerMap[p.workerId]) workerMap[p.workerId] = [];
      workerMap[p.workerId].push(p);
    }

    // Build break status per worker
    const workers = {};
    for (const [workerId, wPunches] of Object.entries(workerMap)) {
      const breaks = {};
      for (const p of wPunches) {
        const breakName = p.note; // "Tea Break" or "Lunch Break"
        if (!breaks[breakName]) breaks[breakName] = { name: breakName, startTime: null, endTime: null, active: false, durationMins: null };
        if (p.punchType === 'OUT') {
          breaks[breakName].startTime = p.punchTime;
          breaks[breakName].active = true;
        }
        if (p.punchType === 'IN') {
          breaks[breakName].endTime = p.punchTime;
          breaks[breakName].active = false;
          if (breaks[breakName].startTime) {
            breaks[breakName].durationMins = Math.round((new Date(p.punchTime) - new Date(breaks[breakName].startTime)) / 60000);
          }
        }
      }
      workers[workerId] = Object.values(breaks);
    }

    // Get break configuration from WorkShift — find the most common one among org workers
    let breakConfig = [];
    // Breaks that are part of the paid day need no Break buttons: nothing is measured or cut.
    // shortcut: like breakConfig, this follows the hospital's most used work shift, not each
    // worker's own; read it per worker when a hospital mixes paid and unpaid breaks.
    let breaksPaid = false;
    try {
      const [topShift, org] = await Promise.all([
        prisma.workShift.findFirst({
          where: { orgId, isActive: true },
          orderBy: { workers: { _count: 'desc' } },
          select: { breaks: true, autoDeductBreaks: true }
        }),
        prisma.organization.findUnique({ where: { id: orgId }, select: { attendanceMode: true } })
      ]);
      if (topShift && topShift.breaks && Array.isArray(topShift.breaks)) {
        breakConfig = topShift.breaks;
      }
      breaksPaid = !!topShift && topShift.autoDeductBreaks === false && org?.attendanceMode === 'semi';
    } catch { /* WorkShift migration not applied */ }

    return { date, shift, workers, breakConfig, breaksPaid };
  });

  // ── Batch start/end break for multiple workers ──
  fastify.post('/time-punch/break', async (request, reply) => {
    const orgId = request.user.orgId;

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { attendanceMode: true }
    });
    if (!org || (org.attendanceMode !== 'semi' && org.attendanceMode !== 'advanced')) {
      return reply.code(400).send({ error: 'Break management requires semi or advanced attendance mode' });
    }

    const schema = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift: z.enum(VALID_SHIFTS),
      breakName: z.string().min(1).max(50),
      action: z.enum(['start', 'end']),
      workerIds: z.array(z.string().uuid()).min(1).max(200).transform(ids => [...new Set(ids)])
    });

    const data = schema.parse(request.body);

    if (!(await orgBreakNames(orgId)).has(data.breakName)) {
      return reply.code(400).send({ error: 'Validation failed', details: ['breakName: not a break set up for this hospital'] });
    }

    if (!isValidDateStr(data.date)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    // Only allow today or yesterday for non-admins
    const dateObj = new Date(data.date + 'T00:00:00Z');
    const today = new Date(getISTDateStr() + 'T00:00:00Z'); // today in India (UTC midnight is still yesterday until 05:30 IST)
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (request.user.role !== 'ADMIN' && dateObj < yesterday) {
      return reply.code(400).send({ error: 'Cannot manage breaks for dates older than yesterday' });
    }

    // Verify workers belong to this org and are active
    const workers = await prisma.worker.findMany({
      where: { id: { in: data.workerIds }, orgId, isActive: true },
      select: { id: true, workShiftId: true }
    });
    const validIds = new Set(workers.map(w => w.id));
    const invalid = data.workerIds.filter(id => !validIds.has(id));
    if (invalid.length) {
      return reply.code(400).send({ error: `${invalid.length} worker(s) not found or inactive` });
    }

    // Check for conflicts: can't start if already on this break, can't end if not on this break
    const existingPunches = await prisma.timePunch.findMany({
      where: {
        orgId,
        date: dateObj,
        shift: data.shift,
        workerId: { in: data.workerIds },
        isAutoBreak: false,
        note: data.breakName
      },
      orderBy: { punchTime: 'asc' }
    });

    // Build per-worker break state
    const workerBreakState = {};
    for (const p of existingPunches) {
      if (!workerBreakState[p.workerId]) workerBreakState[p.workerId] = { hasOut: false, hasIn: false };
      if (p.punchType === 'OUT') workerBreakState[p.workerId].hasOut = true;
      if (p.punchType === 'IN') workerBreakState[p.workerId].hasIn = true;
    }

    const errors = [];
    const eligibleWorkerIds = [];

    for (const wId of data.workerIds) {
      const state = workerBreakState[wId] || { hasOut: false, hasIn: false };
      if (data.action === 'start') {
        if (state.hasOut && !state.hasIn) {
          errors.push({ workerId: wId, reason: 'Already on ' + data.breakName });
          continue;
        }
        if (state.hasOut && state.hasIn) {
          errors.push({ workerId: wId, reason: data.breakName + ' already completed' });
          continue;
        }
      }
      if (data.action === 'end') {
        if (!state.hasOut) {
          errors.push({ workerId: wId, reason: data.breakName + ' not started' });
          continue;
        }
        if (state.hasIn) {
          errors.push({ workerId: wId, reason: data.breakName + ' already ended' });
          continue;
        }
      }
      eligibleWorkerIds.push(wId);
    }

    if (!eligibleWorkerIds.length) {
      return reply.code(400).send({ error: 'No eligible workers', details: errors });
    }

    // Also verify that workers have attendance for this shift (must be PRESENT)
    const attendance = await prisma.attendance.findMany({
      where: {
        orgId,
        date: dateObj,
        shift: data.shift,
        workerId: { in: eligibleWorkerIds },
        status: 'PRESENT'
      },
      select: { workerId: true }
    });
    const presentIds = new Set(attendance.map(a => a.workerId));
    const notPresent = eligibleWorkerIds.filter(id => !presentIds.has(id));
    if (notPresent.length) {
      for (const wId of notPresent) errors.push({ workerId: wId, reason: 'Not marked PRESENT' });
    }
    const finalWorkerIds = eligibleWorkerIds.filter(id => presentIds.has(id));

    if (!finalWorkerIds.length) {
      return reply.code(400).send({ error: 'No eligible workers (none marked PRESENT)', details: errors });
    }

    const punchType = data.action === 'start' ? 'OUT' : 'IN';
    const now = new Date();

    // Create punches in transaction
    const created = await prisma.$transaction(
      finalWorkerIds.map(wId => {
        const worker = workers.find(w => w.id === wId);
        const punchData = {
          orgId,
          workerId: wId,
          date: dateObj,
          shift: data.shift,
          punchType,
          punchTime: now,
          note: data.breakName,
          markedById: request.user.id,
          isAutoBreak: false,
          source: request.user.role === 'SUPERVISOR' ? 'supervisor' : 'admin'
        };
        // Add workShiftId if available
        try { if (worker?.workShiftId) punchData.workShiftId = worker.workShiftId; } catch {}
        return prisma.timePunch.create({ data: punchData });
      })
    );

    // If ending break (IN punch), recalculate attendance for each worker
    if (data.action === 'end') {
      for (const wId of finalWorkerIds) {
        const worker = workers.find(w => w.id === wId);
        try {
          await recalculateAndPersist(orgId, wId, data.date, data.shift, request.user.id, worker?.workShiftId || null);
        } catch (recalcErr) {
          fastify.log.error({ err: recalcErr, workerId: wId, date: data.date, shift: data.shift }, 'recalculateAndPersist failed (break end)');
        }
      }
    }

    // Audit log
    prisma.auditLog.create({
      data: {
        orgId,
        actorType: request.user.role === 'ADMIN' ? 'admin' : 'supervisor',
        actorId: request.user.id,
        action: 'break_' + data.action,
        entityType: 'TimePunch',
        ipAddress: request.ip || null,
        userAgent: request.headers['user-agent'] || null,
        newValue: { date: data.date, shift: data.shift, breakName: data.breakName, action: data.action, workerCount: finalWorkerIds.length }
      }
    }).catch(() => {});

    return {
      success: true,
      action: data.action,
      breakName: data.breakName,
      processed: finalWorkerIds.length,
      errors: errors.length ? errors : undefined
    };
  });
}

module.exports = timePunchRoutes;

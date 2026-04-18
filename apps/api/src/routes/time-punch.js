'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { recalculateAndPersist, resolveWorkerShift } = require('../services/attendance-calc');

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
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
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

    // Auto-recalculate for OUT punches (summary needs both IN and OUT)
    const recalcResults = [];
    if (data.punchType === 'OUT') {
      for (const workerId of data.workerIds) {
        const result = await recalculateAndPersist(orgId, workerId, data.date, data.shift, request.user.id, workerShiftMap[workerId] || null);
        if (result) recalcResults.push(result.attendance);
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
      recalculated: recalcResults.length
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

    const punchTime = data.punchTime ? new Date(data.punchTime) : new Date();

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

    // Recalculate on OUT punch
    let recalcResult = null;
    if (data.punchType === 'OUT') {
      recalcResult = await recalculateAndPersist(orgId, data.workerId, dateStr, shift, request.user.id, worker.workShiftId || null);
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
      attendance: recalcResult?.attendance || null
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
      shift: z.enum(VALID_SHIFTS)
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
      where: {
        roster: { orgId, date: dateObj, shift: data.shift }
      },
      select: {
        worker: { select: { id: true, name: true, employeeId: true, type: true, defaultShift: true } }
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

    const clockedIn = workers.filter(w => w.status === 'CLOCKED_IN').length;
    const clockedOut = workers.filter(w => w.status === 'CLOCKED_OUT').length;
    const notPunched = workers.filter(w => w.status === 'NOT_PUNCHED').length;

    return {
      date: dateStr,
      shift: data.shift,
      summary: { total: workers.length, clockedIn, clockedOut, notPunched },
      workers
    };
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
    const recalcResult = await recalculateAndPersist(orgId, punch.workerId, dateStr, punch.shift, request.user.id, punch.workShiftId || null);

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
    const recalcResult = await recalculateAndPersist(orgId, punch.workerId, dateStr, punch.shift, request.user.id, punch.workShiftId || null);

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
      // Resolve worker's work shift for recalculation
      let wsId = null;
      try {
        const w = await prisma.worker.findUnique({ where: { id: data.workerId }, select: { workShiftId: true } });
        wsId = w?.workShiftId || null;
      } catch { /* migration not applied */ }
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
}

module.exports = timePunchRoutes;

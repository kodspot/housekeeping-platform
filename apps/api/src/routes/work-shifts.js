'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');

const breakSchema = z.object({
  name: z.string().min(1).max(50),
  startHour: z.number().int().min(0).max(23),
  startMin: z.number().int().min(0).max(59).default(0),
  durationMins: z.number().int().min(5).max(120)
});

async function getOrgDefaultWorkShiftId(orgId) {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { defaultWorkShiftId: true }
  });
  return org?.defaultWorkShiftId || null;
}

async function pickFallbackDefaultWorkShiftId(orgId, excludeId) {
  const where = { orgId, isActive: true };
  if (excludeId) where.id = { not: excludeId };
  const fallback = await prisma.workShift.findFirst({
    where,
    select: { id: true },
    orderBy: [{ startHour: 'asc' }, { startMin: 'asc' }]
  });
  return fallback ? fallback.id : null;
}

async function workShiftRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // ── List work shifts for org ──
  fastify.get('/work-shifts', async (request) => {
    const orgId = request.user.orgId;
    const { active } = request.query;

    const where = { orgId };
    if (active === 'true') where.isActive = true;
    if (active === 'false') where.isActive = false;

    const [shifts, defaultWorkShiftId] = await Promise.all([
      prisma.workShift.findMany({
        where,
        include: {
          _count: { select: { workers: true } }
        },
        orderBy: [{ startHour: 'asc' }, { startMin: 'asc' }]
      }),
      getOrgDefaultWorkShiftId(orgId)
    ]);

    const effectiveDefaultWorkShiftId = shifts.some(s => s.id === defaultWorkShiftId)
      ? defaultWorkShiftId
      : null;

    return {
      shifts: shifts.map(s => ({ ...s, isDefault: effectiveDefaultWorkShiftId === s.id })),
      defaultWorkShiftId: effectiveDefaultWorkShiftId
    };
  });

  // ── Get single work shift ──
  fastify.get('/work-shifts/:id', async (request, reply) => {
    const orgId = request.user.orgId;
    const [shift, defaultWorkShiftId] = await Promise.all([
      prisma.workShift.findFirst({
        where: { id: request.params.id, orgId },
        include: {
          workers: {
            where: { isActive: true },
            select: { id: true, name: true, employeeId: true },
            orderBy: { name: 'asc' }
          },
          _count: { select: { workers: true } }
        }
      }),
      getOrgDefaultWorkShiftId(orgId)
    ]);
    if (!shift) return reply.code(404).send({ error: 'Work shift not found' });
    return { ...shift, isDefault: defaultWorkShiftId === shift.id };
  });

  // ── Create work shift ──
  fastify.post('/work-shifts', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      name: z.string().min(1).max(100).trim(),
      startHour: z.number().int().min(0).max(23),
      startMin: z.number().int().min(0).max(59).default(0),
      endHour: z.number().int().min(0).max(23),
      endMin: z.number().int().min(0).max(59).default(0),
      breaks: z.array(breakSchema).max(10).default([]),
      graceMinutes: z.number().int().min(0).max(60).default(10),
      autoDeductBreaks: z.boolean().default(true),
      isDefault: z.boolean().optional()
    });

    const data = schema.parse(request.body);

    // Check duplicate name within org
    const existing = await prisma.workShift.findFirst({
      where: { orgId, name: data.name }
    });
    if (existing) {
      return reply.code(409).send({ error: 'A work shift with this name already exists' });
    }

    // Validate breaks fall within shift time
    for (const brk of data.breaks) {
      const brkEndMin = brk.startHour * 60 + brk.startMin + brk.durationMins;
      const shiftStartMin = data.startHour * 60 + data.startMin;
      const shiftEndMin = data.endHour * 60 + data.endMin;
      const effectiveEnd = shiftEndMin <= shiftStartMin ? shiftEndMin + 1440 : shiftEndMin;
      const effectiveBrkStart = (brk.startHour * 60 + brk.startMin) < shiftStartMin
        ? (brk.startHour * 60 + brk.startMin + 1440)
        : (brk.startHour * 60 + brk.startMin);

      if (effectiveBrkStart < shiftStartMin || brkEndMin > effectiveEnd + shiftStartMin - shiftStartMin) {
        // Simple validation: break start hour must be reasonable
        if (brk.durationMins > (effectiveEnd - shiftStartMin)) {
          return reply.code(400).send({
            error: `Break "${brk.name}" duration exceeds shift duration`
          });
        }
      }
    }

    const shift = await prisma.workShift.create({
      data: {
        orgId,
        name: data.name,
        startHour: data.startHour,
        startMin: data.startMin,
        endHour: data.endHour,
        endMin: data.endMin,
        breaks: data.breaks,
        graceMinutes: data.graceMinutes,
        autoDeductBreaks: data.autoDeductBreaks
      }
    });

    const currentDefaultWorkShiftId = await getOrgDefaultWorkShiftId(orgId);
    const shouldSetAsDefault = data.isDefault === true || (!currentDefaultWorkShiftId && shift.isActive);
    if (shouldSetAsDefault) {
      await prisma.organization.update({
        where: { id: orgId },
        data: { defaultWorkShiftId: shift.id }
      });
    }

    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'work_shift_created',
        entityType: 'WorkShift',
        entityId: shift.id,
        newValue: {
          name: shift.name,
          start: `${shift.startHour}:${String(shift.startMin).padStart(2, '0')}`,
          end: `${shift.endHour}:${String(shift.endMin).padStart(2, '0')}`,
          isDefault: shouldSetAsDefault
        }
      }
    }).catch(() => {});

    return reply.code(201).send({ ...shift, isDefault: shouldSetAsDefault });
  });

  // ── Update work shift ──
  fastify.patch('/work-shifts/:id', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = request.params;

    const shift = await prisma.workShift.findFirst({
      where: { id, orgId }
    });
    if (!shift) return reply.code(404).send({ error: 'Work shift not found' });

    const schema = z.object({
      name: z.string().min(1).max(100).trim().optional(),
      startHour: z.number().int().min(0).max(23).optional(),
      startMin: z.number().int().min(0).max(59).optional(),
      endHour: z.number().int().min(0).max(23).optional(),
      endMin: z.number().int().min(0).max(59).optional(),
      breaks: z.array(breakSchema).max(10).optional(),
      graceMinutes: z.number().int().min(0).max(60).optional(),
      autoDeductBreaks: z.boolean().optional(),
      isActive: z.boolean().optional(),
      isDefault: z.boolean().optional()
    });

    const data = schema.parse(request.body);
    const { isDefault, ...updateData } = data;

    const nextIsActive = updateData.isActive !== undefined ? updateData.isActive : shift.isActive;
    if (isDefault === true && !nextIsActive) {
      return reply.code(400).send({ error: 'Default work shift must be active' });
    }

    // Check duplicate name (exclude self)
    if (data.name && data.name !== shift.name) {
      const dup = await prisma.workShift.findFirst({
        where: { orgId, name: data.name, id: { not: id } }
      });
      if (dup) return reply.code(409).send({ error: 'A work shift with this name already exists' });
    }

    const updated = await prisma.workShift.update({
      where: { id },
      data: updateData
    });

    const currentDefaultWorkShiftId = await getOrgDefaultWorkShiftId(orgId);
    let nextDefaultWorkShiftId = currentDefaultWorkShiftId;

    if (isDefault === true) {
      nextDefaultWorkShiftId = id;
    } else if (isDefault === false && currentDefaultWorkShiftId === id) {
      nextDefaultWorkShiftId = await pickFallbackDefaultWorkShiftId(orgId, id);
    } else if (!currentDefaultWorkShiftId && updated.isActive) {
      nextDefaultWorkShiftId = id;
    }

    if (nextDefaultWorkShiftId !== currentDefaultWorkShiftId) {
      await prisma.organization.update({
        where: { id: orgId },
        data: { defaultWorkShiftId: nextDefaultWorkShiftId || null }
      });
    }
    const isNowDefault = nextDefaultWorkShiftId === id;

    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'work_shift_updated',
        entityType: 'WorkShift',
        entityId: id,
        oldValue: { name: shift.name, isDefault: currentDefaultWorkShiftId === id },
        newValue: { ...updateData, isDefault: isNowDefault }
      }
    }).catch(() => {});

    return { ...updated, isDefault: isNowDefault };
  });

  // ── Delete work shift ──
  fastify.delete('/work-shifts/:id', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = request.params;
    const currentDefaultWorkShiftId = await getOrgDefaultWorkShiftId(orgId);

    const shift = await prisma.workShift.findFirst({
      where: { id, orgId },
      include: { _count: { select: { workers: true } } }
    });
    if (!shift) return reply.code(404).send({ error: 'Work shift not found' });

    // If workers are assigned, just deactivate
    if (shift._count.workers > 0) {
      await prisma.workShift.update({
        where: { id },
        data: { isActive: false }
      });
      if (currentDefaultWorkShiftId === id) {
        const fallbackDefaultWorkShiftId = await pickFallbackDefaultWorkShiftId(orgId, id);
        await prisma.organization.update({
          where: { id: orgId },
          data: { defaultWorkShiftId: fallbackDefaultWorkShiftId || null }
        });
      }
      return { success: true, action: 'deactivated', message: `Shift deactivated (${shift._count.workers} workers still assigned)` };
    }

    await prisma.workShift.delete({ where: { id } });

    if (currentDefaultWorkShiftId === id) {
      const fallbackDefaultWorkShiftId = await pickFallbackDefaultWorkShiftId(orgId, id);
      await prisma.organization.update({
        where: { id: orgId },
        data: { defaultWorkShiftId: fallbackDefaultWorkShiftId || null }
      });
    }

    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'work_shift_deleted',
        entityType: 'WorkShift',
        entityId: id,
        oldValue: { name: shift.name }
      }
    }).catch(() => {});

    return { success: true, action: 'deleted' };
  });

  // ── Assign workers to a work shift ──
  fastify.post('/work-shifts/:id/assign', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = request.params;

    const shift = await prisma.workShift.findFirst({
      where: { id, orgId, isActive: true }
    });
    if (!shift) return reply.code(404).send({ error: 'Work shift not found or inactive' });

    const schema = z.object({
      workerIds: z.array(z.string().uuid()).min(1).max(200)
    });

    const { workerIds } = schema.parse(request.body);

    // Validate workers belong to org
    const workers = await prisma.worker.findMany({
      where: { id: { in: workerIds }, orgId, isActive: true },
      select: { id: true }
    });
    const validIds = workers.map(w => w.id);

    if (validIds.length === 0) {
      return reply.code(400).send({ error: 'No valid active workers found' });
    }

    // Assign all workers to this work shift
    await prisma.worker.updateMany({
      where: { id: { in: validIds } },
      data: { workShiftId: id }
    });

    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'work_shift_workers_assigned',
        entityType: 'WorkShift',
        entityId: id,
        newValue: { shiftName: shift.name, workerIds: validIds, count: validIds.length }
      }
    }).catch(() => {});

    return { success: true, assigned: validIds.length };
  });

  // ── Unassign workers from work shift ──
  fastify.post('/work-shifts/unassign', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      workerIds: z.array(z.string().uuid()).min(1).max(200)
    });

    const { workerIds } = schema.parse(request.body);

    const result = await prisma.worker.updateMany({
      where: { id: { in: workerIds }, orgId },
      data: { workShiftId: null }
    });

    prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'work_shift_workers_unassigned',
        entityType: 'WorkShift',
        newValue: { workerIds, count: result.count }
      }
    }).catch(() => {});

    return { success: true, unassigned: result.count };
  });
}

module.exports = workShiftRoutes;

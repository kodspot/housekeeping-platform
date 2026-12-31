'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { encryptWorkerPII, decryptWorkerPII } = require('../lib/crypto');
const { audit, auditCtx, auditInTransaction } = require('../lib/audit');
const { joinDate } = require('../lib/join-date');
const { toISTDateKey, dateKeyToUtcMidnight } = require('../services/attendance-calendar');

// IST timezone helpers (server runs in UTC on Docker)
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function istToday() {
  const ds = new Date(Date.now() + IST_OFFSET_MS).toISOString().split('T')[0];
  return { start: new Date(ds + 'T00:00:00+05:30'), end: new Date(ds + 'T23:59:59.999+05:30') };
}

async function workerRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);

  // List workers — with search, department filter, sort, pagination
  fastify.get('/workers', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request) => {
    const { active, search, department, sort, page, limit } = request.query;
    const orgId = request.user.orgId;
    const where = { orgId, type: 'WORKER' };

    if (active !== undefined) where.isActive = active === 'true';
    if (department) where.department = department;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { employeeId: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } }
      ];
    }

    // Sort options
    const sortMap = {
      'name': { name: 'asc' },
      'name-desc': { name: 'desc' },
      'newest': { createdAt: 'desc' },
      'oldest': { createdAt: 'asc' },
      'dept': { department: 'asc' },
      'cleanings': { cleaningRecords: { _count: 'desc' } }
    };
    const orderBy = [sortMap[sort] || { name: 'asc' }, { id: 'asc' }]; // equal entries keep one order across pages (H40 L7)

    const pageNum = Math.max(1, parseInt(page) || 1);
    // Up to 1000: the cleaning worker picker and Assign Workers ask for 500 at once (bug A15).
    const take = Math.min(1000, Math.max(1, parseInt(limit) || 25));
    const skip = (pageNum - 1) * take;

    const baseSelect = {
      id: true, employeeId: true, name: true, phone: true, email: true,
      department: true, designation: true, gender: true, dateOfJoin: true,
      isActive: true, defaultShift: true, createdAt: true,
      _count: { select: { cleaningRecords: true } }
    };

    // Try with workShift relation; fall back if migration not yet applied
    let select;
    try {
      select = { ...baseSelect, workShiftId: true, workShift: { select: { id: true, name: true, startHour: true, startMin: true, endHour: true, endMin: true } } };
      await prisma.worker.findFirst({ where: { orgId }, select: { id: true, workShiftId: true } });
    } catch {
      select = baseSelect;
    }

    // Prisma's _count counts every hospital's cleanings on each call (load check): count only this page's workers.
    const [rows, total, activeCount, withoutJoinDate, departments] = await Promise.all([
      prisma.worker.findMany({ where, orderBy, select: { ...select, _count: undefined }, skip, take }),
      prisma.worker.count({ where }),
      prisma.worker.count({ where: { orgId, type: 'WORKER', isActive: true } }),
      // People (workers and supervisors' staff records) counted from the 1st of every month: no joining date.
      prisma.worker.count({ where: { orgId, isActive: true, dateOfJoin: null } }),
      prisma.worker.findMany({
        where: { orgId, type: 'WORKER' },
        select: { department: true },
        distinct: ['department']
      })
    ]);
    const deptList = departments.map(d => d.department).filter(Boolean).sort();
    const counts = new Map((await prisma.$queryRaw`
      SELECT "B" AS id, COUNT(*)::int AS n FROM "_CleaningRecordToWorker"
      WHERE "B" = ANY(${rows.map(w => w.id)}) GROUP BY "B"`).map(c => [c.id, c.n]));
    // Same keys in the same order as before (_count sits between createdAt and workShiftId).
    const workers = rows.map(w => Object.fromEntries(Object.keys(select).map(k =>
      [k, k === '_count' ? { cleaningRecords: counts.get(w.id) || 0 } : w[k]])));

    return {
      workers,
      departments: deptList,
      page: pageNum,
      limit: take,
      total,
      activeCount,
      withoutJoinDate,
      totalPages: Math.ceil(total / take)
    };
  });

  // Get single worker
  fastify.get('/workers/:id', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const worker = await prisma.worker.findFirst({
      where: { id, orgId: request.user.orgId }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });
    return decryptWorkerPII(worker);
  });

  // Create worker
  fastify.post('/workers', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const schema = z.object({
      employeeId: z.string().max(50).optional(),
      name: z.string().min(1).max(100).trim(),
      phone: z.string().max(20).optional(),
      email: z.string().email().max(200).optional().or(z.literal('')),
      address: z.string().max(500).optional(),
      department: z.string().max(100).optional(),
      designation: z.string().max(100).optional(),
      dateOfBirth: z.string().optional(),
      dateOfJoin: z.string().optional(),
      gender: z.enum(['Male', 'Female', 'Other']).optional().or(z.literal('')),
      bloodGroup: z.string().max(10).optional(),
      aadharNo: z.string().max(20).optional(),
      notes: z.string().max(1000).optional(),
      defaultShift: z.enum(['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL']).optional().nullable(),
      workShiftId: z.string().uuid().optional().nullable()
    });

    const data = schema.parse(request.body);
    const orgId = request.user.orgId;

    // The work shift must be this hospital's own (bug S4).
    if (data.workShiftId && !(await prisma.workShift.findFirst({ where: { id: data.workShiftId, orgId }, select: { id: true } }))) {
      return reply.code(400).send({ error: 'Work shift not found' });
    }

    // Check duplicate name within org (scoped to WORKER type only)
    const dupName = await prisma.worker.findFirst({ where: { orgId, name: data.name, type: 'WORKER' } });
    if (dupName) return reply.code(409).send({ error: 'A worker with this name already exists' });

    if (data.employeeId) {
      const dupId = await prisma.worker.findFirst({ where: { orgId, employeeId: data.employeeId, type: 'WORKER' } });
      if (dupId) return reply.code(409).send({ error: 'A worker with this employee ID already exists' });
    }

    const workerData = {
        orgId,
        name: data.name,
        employeeId: data.employeeId || null,
        phone: data.phone || null,
        email: data.email || null,
        address: data.address || null,
        department: data.department || null,
        designation: data.designation || null,
        dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : null,
        dateOfJoin: joinDate(data.dateOfJoin), // none given: today
        gender: data.gender || null,
        bloodGroup: data.bloodGroup || null,
        aadharNo: data.aadharNo || null,
        notes: data.notes || null,
        defaultShift: data.defaultShift || null,
        workShiftId: data.workShiftId || null
    };
    encryptWorkerPII(workerData);

    const worker = await prisma.worker.create({ data: workerData });

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'worker_created',
        entityType: 'Worker',
        entityId: worker.id,
        newValue: { name: worker.name, employeeId: worker.employeeId }
      }
    });

    return decryptWorkerPII(worker);
  });

  // Add a list of workers in one go (master audit M44: day-1 onboarding of a hospital's staff).
  // The same checks as a single add, all or nothing; personal details are added later per worker.
  fastify.post('/workers/bulk', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const schema = z.object({
      workShiftId: z.string().uuid().optional().nullable(),
      workers: z.array(z.object({
        name: z.string().trim().min(1).max(100),
        employeeId: z.string().trim().max(50).optional(),
        phone: z.string().trim().max(20).optional()
      })).min(1).max(500)
    });
    const data = schema.parse(request.body);
    const orgId = request.user.orgId;

    // The work shift must be this hospital's own (bug S4).
    if (data.workShiftId && !(await prisma.workShift.findFirst({ where: { id: data.workShiftId, orgId }, select: { id: true } }))) {
      return reply.code(400).send({ error: 'Work shift not found' });
    }
    const repeated = (values) => { const seen = new Set(); return [...new Set(values.filter((v) => { const k = v.toLowerCase(); if (seen.has(k)) return true; seen.add(k); return false; }))]; };
    const names = data.workers.map((w) => w.name);
    const ids = data.workers.map((w) => w.employeeId).filter(Boolean);
    const twiceNames = repeated(names);
    if (twiceNames.length) return reply.code(400).send({ error: 'The same name is in the list more than once: ' + twiceNames.slice(0, 10).join(', ') });
    const twiceIds = repeated(ids);
    if (twiceIds.length) return reply.code(400).send({ error: 'The same employee ID is in the list more than once: ' + twiceIds.slice(0, 10).join(', ') });

    const [nameClash, idClash] = await Promise.all([
      prisma.worker.findMany({ where: { orgId, type: 'WORKER', name: { in: names } }, select: { name: true } }),
      ids.length ? prisma.worker.findMany({ where: { orgId, employeeId: { in: ids } }, select: { employeeId: true } }) : []
    ]);
    if (nameClash.length) return reply.code(409).send({ error: 'A worker with this name already exists: ' + nameClash.map((w) => w.name).slice(0, 10).join(', ') });
    if (idClash.length) return reply.code(409).send({ error: 'This employee ID is already used: ' + idClash.map((w) => w.employeeId).slice(0, 10).join(', ') });

    // The workers and their audit row are saved together, or nothing is.
    const created = await prisma.$transaction(async (tx) => {
      const rows = [];
      for (const w of data.workers) {
        rows.push(await tx.worker.create({
          data: { orgId, name: w.name, employeeId: w.employeeId || null, phone: w.phone || null, workShiftId: data.workShiftId || null, dateOfJoin: joinDate() },
          select: { id: true, name: true, employeeId: true }
        }));
      }
      await auditInTransaction(tx, {
        ...auditCtx(request),
        action: 'worker_bulk_created',
        entityType: 'Worker',
        newValue: { count: rows.length, workShiftId: data.workShiftId || null, names: rows.slice(0, 50).map((w) => w.name) }
      });
      return rows;
    }, { timeout: 30000 });

    return { count: created.length, created };
  });

  // Update worker
  // People with no joining date are counted from the 1st of every month. The admin's one step
  // for them (owner 2026-12-30): each gets the day their record was made (India date). Only
  // this hospital's active people without a date (the ones the list counted); nobody who has
  // one is touched. One update per day of joining, not per person. Kept in the history.
  fastify.post('/workers/join-dates', {
    preHandler: [requireRole('ADMIN')]
  }, async (request) => {
    const orgId = request.user.orgId;
    const updated = await prisma.$transaction(async (tx) => {
      const people = await tx.worker.findMany({ where: { orgId, isActive: true, dateOfJoin: null }, select: { id: true, createdAt: true } });
      const byDay = new Map();
      for (const p of people) {
        const day = toISTDateKey(p.createdAt);
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(p.id);
      }
      for (const [day, ids] of byDay) {
        await tx.worker.updateMany({ where: { orgId, id: { in: ids }, dateOfJoin: null }, data: { dateOfJoin: dateKeyToUtcMidnight(day) } });
      }
      if (people.length) {
        await auditInTransaction(tx, {
          ...auditCtx(request), orgId, action: 'join_dates_filled', entityType: 'Worker', entityId: null,
          newValue: { count: people.length, workerIds: people.slice(0, 200).map((p) => p.id), from: 'the day each record was made' }
        });
      }
      return people.length;
    });
    return { updated };
  });

  fastify.patch('/workers/:id', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const schema = z.object({
      employeeId: z.string().max(50).optional().nullable().or(z.literal('')),
      name: z.string().min(1).max(100).trim().optional(),
      phone: z.string().max(20).optional().nullable().or(z.literal('')),
      email: z.string().email().max(200).optional().nullable().or(z.literal('')),
      address: z.string().max(500).optional().nullable().or(z.literal('')),
      department: z.string().max(100).optional().nullable().or(z.literal('')),
      designation: z.string().max(100).optional().nullable().or(z.literal('')),
      dateOfBirth: z.string().optional().nullable().or(z.literal('')),
      dateOfJoin: z.string().optional().nullable().or(z.literal('')),
      gender: z.enum(['Male', 'Female', 'Other']).optional().nullable().or(z.literal('')),
      bloodGroup: z.string().max(10).optional().nullable().or(z.literal('')),
      aadharNo: z.string().max(20).optional().nullable().or(z.literal('')),
      notes: z.string().max(1000).optional().nullable().or(z.literal('')),
      defaultShift: z.enum(['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL']).optional().nullable(),
      workShiftId: z.string().uuid().optional().nullable(),
      isActive: z.boolean().optional()
    });

    const data = schema.parse(request.body);

    const worker = await prisma.worker.findFirst({
      where: { id, orgId: request.user.orgId }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });

    // The work shift must be this hospital's own (bug S4).
    if (data.workShiftId && !(await prisma.workShift.findFirst({ where: { id: data.workShiftId, orgId: request.user.orgId }, select: { id: true } }))) {
      return reply.code(400).send({ error: 'Work shift not found' });
    }

    // Check duplicate name (scoped to WORKER type, exclude self)
    if (data.name && data.name !== worker.name) {
      const dup = await prisma.worker.findFirst({ where: { orgId: request.user.orgId, name: data.name, type: 'WORKER', id: { not: id } } });
      if (dup) return reply.code(409).send({ error: 'A worker with this name already exists' });
    }

    // Check duplicate employeeId (scoped to WORKER type, exclude self)
    if (data.employeeId && data.employeeId !== worker.employeeId) {
      const dup = await prisma.worker.findFirst({ where: { orgId: request.user.orgId, employeeId: data.employeeId, type: 'WORKER', id: { not: id } } });
      if (dup) return reply.code(409).send({ error: 'A worker with this employee ID already exists' });
    }

    // Normalize empty strings to null for clearable fields
    const clearableFields = ['employeeId', 'phone', 'email', 'address', 'department', 'designation', 'bloodGroup', 'aadharNo', 'notes', 'gender', 'defaultShift', 'workShiftId'];
    for (const f of clearableFields) {
      if (data[f] === '') data[f] = null;
    }
    if (data.dateOfBirth === '') data.dateOfBirth = null;
    else if (data.dateOfBirth) data.dateOfBirth = new Date(data.dateOfBirth);
    if (data.dateOfJoin === '') data.dateOfJoin = null;
    else if (data.dateOfJoin) data.dateOfJoin = new Date(data.dateOfJoin);

    // Audit log for status changes
    if (data.isActive !== undefined && data.isActive !== worker.isActive) {
      await prisma.auditLog.create({
        data: {
          orgId: request.user.orgId,
          actorType: 'admin',
          actorId: request.user.id,
          action: data.isActive ? 'worker_reactivated' : 'worker_deactivated',
          entityType: 'Worker',
          entityId: id,
          oldValue: { isActive: worker.isActive },
          newValue: { isActive: data.isActive }
        }
      });
    }

    // Encrypt sensitive fields before write
    encryptWorkerPII(data);

    const updated = await prisma.worker.update({ where: { id }, data });
    audit({ ...auditCtx(request), action: 'worker_updated', entityType: 'Worker', entityId: id, newValue: { fields: Object.keys(data) } });
    return decryptWorkerPII(updated);
  });

  // Deactivate worker (using DELETE for REST convention)
  fastify.delete('/workers/:id', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;

    const worker = await prisma.worker.findFirst({
      where: { id, orgId: request.user.orgId }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });

    await prisma.worker.update({ where: { id }, data: { isActive: false } });

    await prisma.auditLog.create({
      data: {
        orgId: request.user.orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'worker_deactivated',
        entityType: 'Worker',
        entityId: id,
        oldValue: { name: worker.name }
      }
    });

    return { success: true, message: 'Worker deactivated' };
  });

  // Worker cleaning stats by period
  fastify.get('/workers/:id/stats', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const worker = await prisma.worker.findFirst({
      where: { id, orgId: request.user.orgId }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });

    const { start: today } = istToday();
    const weekAgo = new Date(today); weekAgo.setDate(weekAgo.getDate() - 7);
    const monthAgo = new Date(today); monthAgo.setMonth(monthAgo.getMonth() - 1);
    const yearAgo = new Date(today); yearAgo.setFullYear(yearAgo.getFullYear() - 1);

    const base = { workers: { some: { id } } };
    const [daily, weekly, monthly, yearly, total, flagged, lateCount, lastRecord, shiftRecords, locationRecords] = await Promise.all([
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: today } } }),
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: weekAgo } } }),
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: monthAgo } } }),
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: yearAgo } } }),
      prisma.cleaningRecord.count({ where: base }),
      prisma.cleaningRecord.count({ where: { ...base, status: 'FLAGGED' } }),
      prisma.cleaningRecord.count({ where: { ...base, isLate: true } }),
      prisma.cleaningRecord.findFirst({ where: base, orderBy: { cleanedAt: 'desc' }, select: { cleanedAt: true } }),
      prisma.cleaningRecord.groupBy({ by: ['shift'], where: base, _count: true }),
      prisma.cleaningRecord.groupBy({ by: ['locationId'], where: base, _count: true, orderBy: { _count: { locationId: 'desc' } }, take: 5 })
    ]);

    // Resolve location names
    const locIds = locationRecords.map(r => r.locationId);
    const locations = locIds.length ? await prisma.location.findMany({
      where: { id: { in: locIds } },
      select: { id: true, name: true }
    }) : [];
    const locMap = {};
    for (const l of locations) locMap[l.id] = l.name;

    const shifts = {};
    for (const r of shiftRecords) shifts[r.shift] = r._count;

    const topLocations = locationRecords.map(r => ({
      name: locMap[r.locationId] || 'Unknown',
      count: r._count
    }));

    return {
      daily, weekly, monthly, yearly, total,
      flagged, lateCount,
      lastActivity: lastRecord ? lastRecord.cleanedAt : null,
      shifts,
      topLocations
    };
  });

  // Permanent delete worker (must be deactivated first)
  fastify.delete('/workers/:id/permanent', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const worker = await prisma.worker.findFirst({
      where: { id, orgId: request.user.orgId }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });
    if (worker.isActive) {
      return reply.code(400).send({ error: 'Worker must be deactivated before permanent deletion' });
    }

    // History stays: the database would delete the worker's attendance, punches and leave with
    // them (onDelete: Cascade). Cleaning records are kept either way, only unlinked below.
    const [attendance, timePunches, leaveRequests, leaveTransactions] = await Promise.all([
      prisma.attendance.count({ where: { workerId: id } }),
      prisma.timePunch.count({ where: { workerId: id } }),
      prisma.leaveRequest.count({ where: { workerId: id } }),
      prisma.leaveTransaction.count({ where: { workerId: id } })
    ]);
    if (attendance || timePunches || leaveRequests || leaveTransactions) {
      return reply.code(409).send({
        error: 'Cannot permanently delete worker with operational history. They will remain archived.',
        attendance, timePunches, leaveRequests, leaveTransactions
      });
    }

    // Disconnect many-to-many relations and delete dependent records, then delete worker — all in one transaction
    await prisma.$transaction([
      prisma.dutyRosterWorker.deleteMany({ where: { workerId: id } }),
      prisma.worker.update({ where: { id }, data: { cleaningRecords: { set: [] }, ticketsResolved: { set: [] } } }),
      prisma.worker.delete({ where: { id } }),
    ]);

    await prisma.auditLog.create({
      data: {
        orgId: request.user.orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'worker_deleted_permanent',
        entityType: 'Worker',
        entityId: id,
        oldValue: { name: worker.name, employeeId: worker.employeeId }
      }
    });

    return { success: true, message: 'Worker permanently deleted' };
  });

  // ── Worker Floor Assignments ──

  // Get assignments for a worker
  fastify.get('/workers/:id/assignments', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request, reply) => {
    const { id } = request.params;
    const worker = await prisma.worker.findFirst({
      where: { id, orgId: request.user.orgId }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });

    const assignments = await prisma.workerAssignment.findMany({
      where: { workerId: id, orgId: request.user.orgId },
      include: { location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } } },
      orderBy: { createdAt: 'asc' }
    });

    return { assignments };
  });

  // Set assignments for a worker (replace all)
  fastify.put('/workers/:id/assignments', {
    preHandler: [requireRole('ADMIN')]
  }, async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;

    const schema = z.object({
      locationIds: z.array(z.string().uuid()),
      primaryLocationId: z.string().uuid().optional().nullable()
    });

    const data = schema.parse(request.body);

    const worker = await prisma.worker.findFirst({ where: { id, orgId } });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });

    // Validate all locations exist and belong to org
    if (data.locationIds.length > 0) {
      const locations = await prisma.location.findMany({
        where: { id: { in: data.locationIds }, orgId, isActive: true }
      });
      if (locations.length !== data.locationIds.length) {
        return reply.code(400).send({ error: 'One or more locations not found' });
      }
    }

    // Delete existing assignments and create new ones
    await prisma.workerAssignment.deleteMany({ where: { workerId: id, orgId } });

    if (data.locationIds.length > 0) {
      await prisma.workerAssignment.createMany({
        data: data.locationIds.map(locId => ({
          orgId,
          workerId: id,
          locationId: locId,
          isPrimary: locId === data.primaryLocationId
        }))
      });
    }

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'worker_assignments_updated',
        entityType: 'Worker',
        entityId: id,
        newValue: { locationIds: data.locationIds, primaryLocationId: data.primaryLocationId }
      }
    });

    // Return updated assignments
    const assignments = await prisma.workerAssignment.findMany({
      where: { workerId: id, orgId },
      include: { location: { select: { id: true, name: true, type: true, parent: { select: { name: true } } } } }
    });

    return { success: true, assignments };
  });

  // Get workers assigned to a location (floor-centric view)
  fastify.get('/workers/by-location/:locationId', {
    preHandler: [requireRole('ADMIN', 'SUPERVISOR')]
  }, async (request, reply) => {
    const { locationId } = request.params;
    const orgId = request.user.orgId;

    const location = await prisma.location.findFirst({ where: { id: locationId, orgId } });
    if (!location) return reply.code(404).send({ error: 'Location not found' });

    const assignments = await prisma.workerAssignment.findMany({
      where: { locationId, orgId },
      include: {
        worker: {
          select: { id: true, name: true, employeeId: true, phone: true, isActive: true, department: true }
        }
      },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }]
    });

    return {
      location: { id: location.id, name: location.name, type: location.type },
      workers: assignments.map(a => ({ ...a.worker, isPrimary: a.isPrimary, assignmentId: a.id }))
    };
  });
}

module.exports = workerRoutes;

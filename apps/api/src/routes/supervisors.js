'use strict';

const bcrypt = require('bcrypt');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { BCRYPT_COST, passwordSchema } = require('../lib/security');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { joinDate } = require('../lib/join-date');
// A supervisor's Aadhaar number and blood group are stored encrypted, like a worker's (bug S5).
// Rows stored as typed before this are read as they are and encrypted on their next save.
const { encryptField, encryptWorkerPII, decryptWorkerPII } = require('../lib/crypto');

// IST timezone helper (server runs in UTC on Docker)
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function istToday() {
  const ds = new Date(Date.now() + IST_OFFSET_MS).toISOString().split('T')[0];
  return { start: new Date(ds + 'T00:00:00+05:30'), end: new Date(ds + 'T23:59:59.999+05:30') };
}

async function supervisorRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN'));

  // List supervisors â€” with search, filter, sort, pagination
  fastify.get('/supervisors', async (request) => {
    const { active, search, sort, page, limit } = request.query;
    const orgId = request.user.orgId;
    const where = { orgId, role: 'SUPERVISOR' };
    if (active !== undefined) where.isActive = active === 'true';

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } }
      ];
    }

    const sortMap = {
      'name': { name: 'asc' },
      'name-desc': { name: 'desc' },
      'records': { cleaningRecords: { _count: 'desc' } },
      'newest': { createdAt: 'desc' },
      'oldest': { createdAt: 'asc' }
    };
    const orderBy = sortMap[sort] || { name: 'asc' };

    const pageNum = Math.max(1, parseInt(page) || 1);
    const take = Math.min(100, Math.max(1, parseInt(limit) || 25));
    const skip = (pageNum - 1) * take;

    const select = {
      id: true, name: true, email: true, phone: true, designation: true,
      employeeId: true, department: true, gender: true,
      isActive: true, createdAt: true
    };

    const [rows, total, activeCount] = await Promise.all([
      prisma.user.findMany({ where, orderBy, select, skip, take }),
      prisma.user.count({ where }),
      prisma.user.count({ where: { orgId, role: 'SUPERVISOR', isActive: true } })
    ]);
    // Prisma's _count counts every hospital's rows on each call (load check): count only this page's supervisors.
    const ids = rows.map(s => s.id);
    const [records, tickets] = await Promise.all([
      prisma.cleaningRecord.groupBy({ by: ['supervisorId'], where: { supervisorId: { in: ids } }, _count: { _all: true } }),
      prisma.ticket.groupBy({ by: ['assignedToId'], where: { assignedToId: { in: ids } }, _count: { _all: true } })
    ]);
    const recordCount = new Map(records.map(r => [r.supervisorId, r._count._all]));
    const ticketCount = new Map(tickets.map(t => [t.assignedToId, t._count._all]));
    const supervisors = rows.map(s => ({
      ...s, _count: { cleaningRecords: recordCount.get(s.id) || 0, ticketsAssigned: ticketCount.get(s.id) || 0 }
    }));

    return {
      supervisors,
      page: pageNum,
      limit: take,
      total,
      activeCount,
      totalPages: Math.ceil(total / take)
    };
  });

  // Get single supervisor (for View Detail / Edit)
  fastify.get('/supervisors/:id', async (request, reply) => {
    const { id } = request.params;
    const user = await prisma.user.findFirst({
      where: { id, orgId: request.user.orgId, role: 'SUPERVISOR' },
      select: {
        id: true, name: true, email: true, phone: true, designation: true,
        employeeId: true, department: true, gender: true, bloodGroup: true,
        dateOfBirth: true, dateOfJoin: true, address: true, aadharNo: true, notes: true,
        isActive: true, createdAt: true, updatedAt: true
      }
    });
    if (!user) return reply.code(404).send({ error: 'Supervisor not found' });
    // Counted for this supervisor only (Prisma's _count read every hospital's rows).
    const [cleaningRecords, ticketsAssigned] = await Promise.all([
      prisma.cleaningRecord.count({ where: { supervisorId: id } }),
      prisma.ticket.count({ where: { assignedToId: id } })
    ]);
    return decryptWorkerPII({ ...user, _count: { cleaningRecords, ticketsAssigned } });
  });

  // Create supervisor
  fastify.post('/supervisors', async (request, reply) => {
    const schema = z.object({
      name: z.string().min(1).max(100).trim(),
      email: z.string().email().max(200),
      phone: z.string().max(20).optional().or(z.literal('')),
      designation: z.string().max(100).optional().or(z.literal('')),
      employeeId: z.string().max(50).optional().or(z.literal('')),
      department: z.string().max(100).optional().or(z.literal('')),
      gender: z.enum(['Male','Female','Other']).optional().or(z.literal('')),
      bloodGroup: z.string().max(10).optional().or(z.literal('')),
      dateOfBirth: z.string().optional().or(z.literal('')),
      dateOfJoin: z.string().optional().or(z.literal('')),
      address: z.string().max(500).optional().or(z.literal('')),
      aadharNo: z.string().max(20).optional().or(z.literal('')),
      notes: z.string().max(1000).optional().or(z.literal('')),
      password: passwordSchema
    });

    const data = schema.parse(request.body);
    const normalizedEmail = data.email.toLowerCase().trim();
    const orgId = request.user.orgId;

    const existing = await prisma.user.findUnique({
      where: { orgId_email: { orgId, email: normalizedEmail } }
    });
    if (existing) return reply.code(409).send({ error: 'A user with this email already exists' });

    const passwordHash = await bcrypt.hash(data.password, BCRYPT_COST);

    const supervisor = await prisma.user.create({
      data: {
        orgId,
        name: data.name,
        email: normalizedEmail,
        phone: data.phone || null,
        designation: data.designation || null,
        employeeId: data.employeeId || null,
        department: data.department || null,
        gender: data.gender || null,
        bloodGroup: encryptField(data.bloodGroup) || null,
        dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : null,
        dateOfJoin: joinDate(data.dateOfJoin), // none given means today, as on the staff record below
        address: data.address || null,
        aadharNo: encryptField(data.aadharNo) || null,
        notes: data.notes || null,
        passwordHash,
        role: 'SUPERVISOR',
        // Linked Worker record for supervisor attendance tracking, saved in the same write as the
        // login: both or neither (bug A22: a clashing employee ID used to leave a login without one).
        linkedWorkerProfile: {
          create: {
            orgId,
            type: 'SUPERVISOR',
            name: data.name,
            phone: data.phone || null,
            email: normalizedEmail,
            employeeId: data.employeeId || null,
            department: data.department || null,
            designation: data.designation || 'Supervisor',
            gender: data.gender || null,
            bloodGroup: encryptField(data.bloodGroup) || null,
            dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : null,
            dateOfJoin: joinDate(data.dateOfJoin), // the staff record's: none given means today
            address: data.address || null,
            aadharNo: encryptField(data.aadharNo) || null,
            notes: data.notes || null
          }
        }
      },
      select: { id: true, name: true, email: true, phone: true, designation: true, role: true, createdAt: true }
    });

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'supervisor_created',
        entityType: 'User',
        entityId: supervisor.id,
        newValue: { name: supervisor.name, email: supervisor.email }
      }
    });

    return supervisor;
  });

  // Update supervisor â€” with audit logging
  fastify.patch('/supervisors/:id', async (request, reply) => {
    const { id } = request.params;
    const schema = z.object({
      name: z.string().min(1).max(100).trim().optional(),
      phone: z.string().max(20).optional().nullable().or(z.literal('')),
      designation: z.string().max(100).optional().nullable().or(z.literal('')),
      employeeId: z.string().max(50).optional().nullable().or(z.literal('')),
      department: z.string().max(100).optional().nullable().or(z.literal('')),
      gender: z.enum(['Male','Female','Other']).optional().nullable().or(z.literal('')),
      bloodGroup: z.string().max(10).optional().nullable().or(z.literal('')),
      dateOfBirth: z.string().optional().nullable().or(z.literal('')),
      dateOfJoin: z.string().optional().nullable().or(z.literal('')),
      address: z.string().max(500).optional().nullable().or(z.literal('')),
      aadharNo: z.string().max(20).optional().nullable().or(z.literal('')),
      notes: z.string().max(1000).optional().nullable().or(z.literal('')),
      isActive: z.boolean().optional()
    });

    const data = schema.parse(request.body);
    const orgId = request.user.orgId;

    // Normalize empty strings to null
    if (data.phone === '') data.phone = null;
    if (data.designation === '') data.designation = null;
    if (data.employeeId === '') data.employeeId = null;
    if (data.department === '') data.department = null;
    if (data.gender === '') data.gender = null;
    if (data.bloodGroup === '') data.bloodGroup = null;
    if (data.address === '') data.address = null;
    if (data.aadharNo === '') data.aadharNo = null;
    if (data.notes === '') data.notes = null;
    // Convert date strings to Date objects
    if (data.dateOfBirth === '') data.dateOfBirth = null;
    else if (data.dateOfBirth) data.dateOfBirth = new Date(data.dateOfBirth);
    if (data.dateOfJoin === '') data.dateOfJoin = null;
    else if (data.dateOfJoin) data.dateOfJoin = new Date(data.dateOfJoin);

    const user = await prisma.user.findFirst({
      where: { id, orgId, role: 'SUPERVISOR' }
    });
    if (!user) return reply.code(404).send({ error: 'Supervisor not found' });

    const stored = encryptWorkerPII({ ...data }); // what is written: identity fields encrypted
    const before = decryptWorkerPII({ aadharNo: user.aadharNo, bloodGroup: user.bloodGroup });
    // One transaction: the login, its audit row and its linked Worker are saved together or not at
    // all (bug A22: a clashing employee ID used to save the login and the audit row, not the Worker).
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.user.update({
        where: { id },
        data: stored,
        select: { id: true, name: true, email: true, phone: true, designation: true, isActive: true }
      });

      // Audit log â€” track changes
      const changes = {};
      for (const key of Object.keys(data)) {
        // Identity fields: the log says that they changed, never the values (bug S5).
        if (key === 'aadharNo' || key === 'bloodGroup') { if (data[key] !== before[key]) changes[key] = { changed: true }; continue; }
        if (data[key] !== user[key]) changes[key] = { from: user[key], to: data[key] };
      }
      if (Object.keys(changes).length > 0) {
        await tx.auditLog.create({
          data: {
            orgId,
            actorType: 'admin',
            actorId: request.user.id,
            action: data.isActive === false ? 'supervisor_deactivated' : data.isActive === true ? 'supervisor_reactivated' : 'supervisor_updated',
            entityType: 'User',
            entityId: id,
            oldValue: { name: user.name, email: user.email },
            newValue: changes
          }
        });
      }

      // Sync linked Worker record with supervisor profile changes
      const syncFields = {};
      if (data.name !== undefined) syncFields.name = data.name;
      if (data.phone !== undefined) syncFields.phone = data.phone;
      if (data.employeeId !== undefined) syncFields.employeeId = data.employeeId;
      if (data.department !== undefined) syncFields.department = data.department;
      if (data.designation !== undefined) syncFields.designation = data.designation;
      if (data.gender !== undefined) syncFields.gender = data.gender;
      if (data.bloodGroup !== undefined) syncFields.bloodGroup = stored.bloodGroup;
      if (data.dateOfBirth !== undefined) syncFields.dateOfBirth = data.dateOfBirth;
      // Only a date that is given: the form sends an empty one for a login that never had a
      // date, and that must not erase the staff record's joining date (review, 30 Dec).
      if (data.dateOfJoin) syncFields.dateOfJoin = data.dateOfJoin;
      if (data.address !== undefined) syncFields.address = data.address;
      if (data.aadharNo !== undefined) syncFields.aadharNo = stored.aadharNo;
      if (data.notes !== undefined) syncFields.notes = data.notes;
      if (data.isActive !== undefined) syncFields.isActive = data.isActive;
      if (Object.keys(syncFields).length > 0) {
        const linkedWorker = await tx.worker.findFirst({ where: { linkedUserId: id } });
        if (linkedWorker) {
          await tx.worker.update({ where: { id: linkedWorker.id }, data: syncFields });
        } else {
          // Create linked Worker if it doesn't exist yet (backward compat)
          await tx.worker.create({
            data: {
              orgId, linkedUserId: id, type: 'SUPERVISOR',
              name: row.name, phone: row.phone, email: user.email,
              employeeId: data.employeeId !== undefined ? data.employeeId : user.employeeId,
              department: data.department !== undefined ? data.department : user.department,
              designation: data.designation !== undefined ? data.designation : (user.designation || 'Supervisor'),
              gender: data.gender !== undefined ? data.gender : user.gender,
              bloodGroup: data.bloodGroup !== undefined ? stored.bloodGroup : user.bloodGroup,
              dateOfBirth: data.dateOfBirth !== undefined ? data.dateOfBirth : user.dateOfBirth,
              dateOfJoin: joinDate(data.dateOfJoin !== undefined ? data.dateOfJoin : user.dateOfJoin),
              address: data.address !== undefined ? data.address : user.address,
              aadharNo: data.aadharNo !== undefined ? stored.aadharNo : user.aadharNo,
              notes: data.notes !== undefined ? data.notes : user.notes,
              isActive: data.isActive !== undefined ? data.isActive : user.isActive
            }
          });
        }
      }
      return row;
    });

    return updated;
  });

  // Reset supervisor password
  fastify.patch('/supervisors/:id/password', async (request, reply) => {
    const { id } = request.params;
    const schema = z.object({
      password: passwordSchema
    });

    const { password } = schema.parse(request.body);

    const user = await prisma.user.findFirst({
      where: { id, orgId: request.user.orgId, role: 'SUPERVISOR' }
    });
    if (!user) return reply.code(404).send({ error: 'Supervisor not found' });

    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    await prisma.user.update({ where: { id }, data: { passwordHash, tokenInvalidBefore: new Date() } });

    await prisma.auditLog.create({
      data: {
        orgId: request.user.orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'supervisor_password_reset',
        entityType: 'User',
        entityId: id
      }
    });

    return { success: true, message: 'Password updated' };
  });

  // Deactivate supervisor (kept for API compatibility)
  fastify.delete('/supervisors/:id', async (request, reply) => {
    const { id } = request.params;

    const user = await prisma.user.findFirst({
      where: { id, orgId: request.user.orgId, role: 'SUPERVISOR' }
    });
    if (!user) return reply.code(404).send({ error: 'Supervisor not found' });

    await prisma.user.update({ where: { id }, data: { isActive: false } });

    // Sync deactivation to linked Worker
    await prisma.worker.updateMany({ where: { linkedUserId: id }, data: { isActive: false } });

    await prisma.auditLog.create({
      data: {
        orgId: request.user.orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'supervisor_deactivated',
        entityType: 'User',
        entityId: id,
        oldValue: { name: user.name }
      }
    });

    return { success: true, message: 'Supervisor deactivated' };
  });

  // Supervisor stats â€” enriched with flagged, tickets, shifts, top locations, late submissions
  fastify.get('/supervisors/:id/stats', async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;
    const user = await prisma.user.findFirst({
      where: { id, orgId, role: 'SUPERVISOR' }
    });
    if (!user) return reply.code(404).send({ error: 'Supervisor not found' });

    const { start: today } = istToday();
    const weekAgo = new Date(today); weekAgo.setDate(weekAgo.getDate() - 7);
    const monthAgo = new Date(today); monthAgo.setMonth(monthAgo.getMonth() - 1);
    const yearAgo = new Date(today); yearAgo.setFullYear(yearAgo.getFullYear() - 1);

    const base = { supervisorId: id };
    const [daily, weekly, monthly, yearly, total, flagged, lateCount, lastRecord, shiftRecords, locationRecords, ticketsAssigned, ticketsResolved, ticketsOpen] = await Promise.all([
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: today } } }),
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: weekAgo } } }),
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: monthAgo } } }),
      prisma.cleaningRecord.count({ where: { ...base, cleanedAt: { gte: yearAgo } } }),
      prisma.cleaningRecord.count({ where: base }),
      prisma.cleaningRecord.count({ where: { ...base, status: 'FLAGGED' } }),
      prisma.cleaningRecord.count({ where: { ...base, isLate: true } }),
      prisma.cleaningRecord.findFirst({ where: base, orderBy: { cleanedAt: 'desc' }, select: { cleanedAt: true } }),
      prisma.cleaningRecord.groupBy({ by: ['shift'], where: base, _count: true }),
      prisma.cleaningRecord.groupBy({ by: ['locationId'], where: base, _count: true, orderBy: { _count: { locationId: 'desc' } }, take: 5 }),
      prisma.ticket.count({ where: { assignedToId: id } }),
      prisma.ticket.count({ where: { assignedToId: id, status: { in: ['RESOLVED', 'CLOSED'] } } }),
      prisma.ticket.count({ where: { assignedToId: id, status: { in: ['OPEN', 'IN_PROGRESS'] } } })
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
      topLocations,
      tickets: { assigned: ticketsAssigned, resolved: ticketsResolved, open: ticketsOpen }
    };
  });

  // Permanent delete supervisor (must be deactivated first, no operational records)
  fastify.delete('/supervisors/:id/permanent', async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;
    const user = await prisma.user.findFirst({
      where: { id, orgId, role: 'SUPERVISOR' }
    });
    if (!user) return reply.code(404).send({ error: 'Supervisor not found' });
    if (user.isActive) {
      return reply.code(400).send({ error: 'Supervisor must be deactivated before permanent deletion' });
    }

    // Check all FK-blocking relations before attempting delete
    const linkedWorker = await prisma.worker.findFirst({ where: { linkedUserId: id } });

    const [recordCount, attendanceMarkedCount, rosterCount, ticketsCreated, ticketsAssigned, workerAttendanceCount] = await Promise.all([
      prisma.cleaningRecord.count({ where: { supervisorId: id } }),
      prisma.attendance.count({ where: { markedById: id } }),
      prisma.dutyRoster.count({ where: { supervisorId: id } }),
      prisma.ticket.count({ where: { createdById: id } }),
      prisma.ticket.count({ where: { assignedToId: id } }),
      linkedWorker ? prisma.attendance.count({ where: { workerId: linkedWorker.id } }) : 0,
    ]);

    const hasHistory = recordCount > 0 || attendanceMarkedCount > 0 || rosterCount > 0
      || ticketsCreated > 0 || ticketsAssigned > 0 || workerAttendanceCount > 0;

    if (hasHistory) {
      return reply.code(409).send({
        error: 'Cannot permanently delete supervisor with operational history. They will remain archived.',
        cleaningRecords: recordCount,
        attendanceMarked: attendanceMarkedCount,
        selfAttendance: workerAttendanceCount,
        dutyRosters: rosterCount,
        ticketsCreated,
        ticketsAssigned,
      });
    }

    // All checks passed — do full cleanup in a single transaction
    const ops = [];
    if (linkedWorker) {
      ops.push(prisma.dutyRosterWorker.deleteMany({ where: { workerId: linkedWorker.id } }));
      ops.push(prisma.worker.update({ where: { id: linkedWorker.id }, data: { cleaningRecords: { set: [] }, ticketsResolved: { set: [] } } }));
      ops.push(prisma.worker.delete({ where: { id: linkedWorker.id } }));
    }
    ops.push(prisma.user.delete({ where: { id } }));
    await prisma.$transaction(ops);

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'admin',
        actorId: request.user.id,
        action: 'supervisor_deleted_permanent',
        entityType: 'User',
        entityId: id,
        oldValue: { name: user.name, email: user.email }
      }
    });

    return { success: true, message: 'Supervisor permanently deleted' };
  });
}

module.exports = supervisorRoutes;

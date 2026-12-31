'use strict';

const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { getISTDateStr } = require('../services/attendance-calendar');
const { authenticateJWT, requireRole } = require('../middleware/auth');

const VALID_SHIFTS = ['MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'GENERAL'];

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

async function leaveRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('ADMIN', 'SUPERVISOR'));

  // ═══════════════════════════════════════════════
  // LEAVE POLICIES (CRUD — Admin only)
  // ═══════════════════════════════════════════════

  // ── List org leave policies ──
  fastify.get('/leave/policies', async (request, reply) => {
    const orgId = request.user.orgId;
    const activeOnly = request.query.activeOnly !== 'false';

    const where = { orgId };
    if (activeOnly) where.isActive = true;

    const policies = await prisma.leavePolicy.findMany({
      where,
      orderBy: { createdAt: 'asc' }
    });

    return { policies };
  });

  // ── Create leave policy (Admin only) ──
  fastify.post('/leave/policies', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can create leave policies' });
    }
    const orgId = request.user.orgId;

    const schema = z.object({
      name: z.string().min(1).max(100).trim(),
      code: z.string().min(1).max(10).trim().toUpperCase(),
      type: z.enum(['PAID', 'UNPAID', 'SICK', 'COMPENSATORY']),
      accrualMode: z.enum(['monthly', 'yearly', 'none']).default('monthly'),
      accrualAmount: z.number().min(0).max(365).default(0),
      accrualDay: z.number().int().min(1).max(31).default(1),
      maxBalance: z.number().min(0).nullable().optional(),
      maxConsecutive: z.number().int().min(1).nullable().optional(),
      carryForward: z.boolean().default(false),
      maxCarryForward: z.number().min(0).nullable().optional(),
      carryForwardExpiryDays: z.number().int().min(1).nullable().optional(),
      requiresApproval: z.boolean().default(false),
      allowHalfDay: z.boolean().default(true),
      allowBackdated: z.boolean().default(false),
      minNoticeDays: z.number().int().min(0).default(0),
      applicableTo: z.enum(['ALL', 'WORKERS', 'SUPERVISORS']).default('ALL')
    });

    const data = schema.parse(request.body);

    // Check for duplicate code
    const existing = await prisma.leavePolicy.findUnique({
      where: { orgId_code: { orgId, code: data.code } }
    });
    if (existing) {
      return reply.code(409).send({ error: `Leave policy with code "${data.code}" already exists` });
    }

    const policy = await prisma.leavePolicy.create({
      data: { orgId, ...data }
    });

    // Audit
    prisma.auditLog.create({
      data: {
        orgId, actorType: 'admin', actorId: request.user.id,
        action: 'leave_policy_created', entityType: 'LeavePolicy', entityId: policy.id,
        ipAddress: request.ip || null, userAgent: request.headers['user-agent'] || null,
        newValue: { name: data.name, code: data.code, type: data.type }
      }
    }).catch(() => {});

    return reply.code(201).send(policy);
  });

  // ── Update leave policy (Admin only) ──
  fastify.patch('/leave/policies/:id', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can update leave policies' });
    }
    const orgId = request.user.orgId;
    const { id } = request.params;

    const policy = await prisma.leavePolicy.findFirst({ where: { id, orgId } });
    if (!policy) return reply.code(404).send({ error: 'Leave policy not found' });

    const schema = z.object({
      name: z.string().min(1).max(100).trim().optional(),
      accrualMode: z.enum(['monthly', 'yearly', 'none']).optional(),
      accrualAmount: z.number().min(0).max(365).optional(),
      accrualDay: z.number().int().min(1).max(31).optional(),
      maxBalance: z.number().min(0).nullable().optional(),
      maxConsecutive: z.number().int().min(1).nullable().optional(),
      carryForward: z.boolean().optional(),
      maxCarryForward: z.number().min(0).nullable().optional(),
      carryForwardExpiryDays: z.number().int().min(1).nullable().optional(),
      requiresApproval: z.boolean().optional(),
      allowHalfDay: z.boolean().optional(),
      allowBackdated: z.boolean().optional(),
      minNoticeDays: z.number().int().min(0).optional(),
      applicableTo: z.enum(['ALL', 'WORKERS', 'SUPERVISORS']).optional(),
      isActive: z.boolean().optional()
    });

    const data = schema.parse(request.body);
    const updated = await prisma.leavePolicy.update({ where: { id }, data });

    return updated;
  });

  // ── Deactivate leave policy (Admin only) ──
  fastify.delete('/leave/policies/:id', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can deactivate leave policies' });
    }
    const orgId = request.user.orgId;
    const { id } = request.params;

    const policy = await prisma.leavePolicy.findFirst({ where: { id, orgId } });
    if (!policy) return reply.code(404).send({ error: 'Leave policy not found' });

    await prisma.leavePolicy.update({ where: { id }, data: { isActive: false } });

    return { success: true };
  });

  // ═══════════════════════════════════════════════
  // LEAVE BALANCES
  // ═══════════════════════════════════════════════

  // ── Get all workers' leave balances ──
  fastify.get('/leave/balances', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      year: z.string().regex(/^\d{4}$/).optional(),
      policyId: z.string().uuid().optional(),
      workerId: z.string().uuid().optional()
    });

    const query = schema.parse(request.query);
    const year = query.year ? parseInt(query.year) : new Date().getFullYear();

    const where = { orgId, year };
    if (query.policyId) where.policyId = query.policyId;
    if (query.workerId) where.workerId = query.workerId;

    const balances = await prisma.leaveBalance.findMany({
      where,
      include: {
        worker: { select: { id: true, name: true, employeeId: true, type: true, isActive: true } },
        policy: { select: { id: true, name: true, code: true, type: true } }
      },
      orderBy: [{ worker: { name: 'asc' } }, { policy: { code: 'asc' } }]
    });

    return { balances, year };
  });

  // ── Get single worker's leave balances ──
  fastify.get('/leave/balances/:workerId', async (request, reply) => {
    const orgId = request.user.orgId;
    const { workerId } = request.params;
    const year = request.query.year ? parseInt(request.query.year) : new Date().getFullYear();

    const worker = await prisma.worker.findFirst({
      where: { id: workerId, orgId },
      select: { id: true, name: true, employeeId: true }
    });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });

    const balances = await prisma.leaveBalance.findMany({
      where: { orgId, workerId, year },
      include: {
        policy: { select: { id: true, name: true, code: true, type: true, maxBalance: true } }
      }
    });

    return { worker, balances, year };
  });

  // ── Admin manual balance adjustment ──
  fastify.post('/leave/adjust', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can adjust leave balances' });
    }
    const orgId = request.user.orgId;

    const schema = z.object({
      workerId: z.string().uuid(),
      policyId: z.string().uuid(),
      amount: z.number().min(-365).max(365), // +ve = credit, -ve = debit
      reason: z.string().min(1).max(500).trim(),
      year: z.number().int().optional()
    });

    const data = schema.parse(request.body);
    const year = data.year || new Date().getFullYear();

    // Validate worker and policy
    const [worker, policy] = await Promise.all([
      prisma.worker.findFirst({ where: { id: data.workerId, orgId } }),
      prisma.leavePolicy.findFirst({ where: { id: data.policyId, orgId } })
    ]);
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });
    if (!policy) return reply.code(404).send({ error: 'Leave policy not found' });

    // Adjust balance inside interactive transaction to prevent race conditions
    const txResult = await prisma.$transaction(async (tx) => {
      let balance = await tx.leaveBalance.upsert({
        where: { workerId_policyId_year: { workerId: data.workerId, policyId: data.policyId, year } },
        create: { orgId, workerId: data.workerId, policyId: data.policyId, year, balance: 0 },
        update: {}
      });

      const newBalance = balance.balance + data.amount;
      const newCredited = data.amount > 0 ? balance.totalCredited + data.amount : balance.totalCredited;
      const newUsed = data.amount < 0 ? balance.totalUsed + Math.abs(data.amount) : balance.totalUsed;

      const updatedBalance = await tx.leaveBalance.update({
        where: { id: balance.id },
        data: {
          balance: newBalance,
          totalCredited: newCredited,
          totalUsed: newUsed
        }
      });

      const transaction = await tx.leaveTransaction.create({
        data: {
          orgId,
          workerId: data.workerId,
          policyId: data.policyId,
          type: 'ADJUSTMENT',
          amount: data.amount,
          balanceAfter: newBalance,
          reason: data.reason,
          createdById: request.user.id
        }
      });

      return { updatedBalance, transaction, newBalance };
    });

    // Audit
    prisma.auditLog.create({
      data: {
        orgId, actorType: 'admin', actorId: request.user.id,
        action: 'leave_balance_adjusted', entityType: 'LeaveBalance',
        ipAddress: request.ip || null, userAgent: request.headers['user-agent'] || null,
        newValue: { workerId: data.workerId, policyCode: policy.code, amount: data.amount, reason: data.reason, balanceAfter: txResult.newBalance }
      }
    }).catch(() => {});

    return { success: true, balance: txResult.updatedBalance, transaction: txResult.transaction };
  });

  // ═══════════════════════════════════════════════
  // APPLY LEAVE (Direct or via Request)
  // ═══════════════════════════════════════════════

  // ── Apply leave for a worker ──
  fastify.post('/leave/apply', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      workerId: z.string().uuid(),
      policyId: z.string().uuid(),
      fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      halfDayType: z.enum(['FIRST_HALF', 'SECOND_HALF']).optional(),
      reason: z.string().max(500).optional(),
      shift: z.enum(VALID_SHIFTS).optional()
    });

    const data = schema.parse(request.body);
    const toDate = data.toDate || data.fromDate;

    if (!isValidDateStr(data.fromDate) || !isValidDateStr(toDate)) {
      return reply.code(400).send({ error: 'Invalid date' });
    }

    const fromDateObj = new Date(data.fromDate + 'T00:00:00Z');
    const toDateObj = new Date(toDate + 'T00:00:00Z');

    if (toDateObj < fromDateObj) {
      return reply.code(400).send({ error: 'toDate must be >= fromDate' });
    }

    // Validate worker and policy
    const [worker, policy] = await Promise.all([
      prisma.worker.findFirst({ where: { id: data.workerId, orgId, isActive: true } }),
      prisma.leavePolicy.findFirst({ where: { id: data.policyId, orgId, isActive: true } })
    ]);
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });
    if (!policy) return reply.code(404).send({ error: 'Leave policy not found or inactive' });

    // Calculate days
    const isHalfDay = !!data.halfDayType;
    let days = 0;
    if (isHalfDay) {
      if (!policy.allowHalfDay) return reply.code(400).send({ error: 'This policy does not allow half-day leave' });
      days = 0.5;
    } else {
      // Count business days between fromDate and toDate
      let dt = new Date(fromDateObj);
      while (dt <= toDateObj) {
        days++;
        dt.setDate(dt.getDate() + 1);
      }
    }

    if (days <= 0) return reply.code(400).send({ error: 'Invalid leave duration' });

    // Check max consecutive
    if (policy.maxConsecutive && days > policy.maxConsecutive) {
      return reply.code(400).send({ error: `Maximum ${policy.maxConsecutive} consecutive days allowed for this policy` });
    }

    // Check backdated
    const today = new Date(getISTDateStr() + 'T00:00:00Z'); // today in India (UTC midnight is still yesterday until 05:30 IST)
    if (!policy.allowBackdated && fromDateObj < today) {
      return reply.code(400).send({ error: 'Backdated leave is not allowed for this policy' });
    }

    // Check advance notice
    if (policy.minNoticeDays > 0) {
      const noticeDays = Math.floor((fromDateObj - today) / 86400000);
      if (noticeDays < policy.minNoticeDays) {
        return reply.code(400).send({ error: `Minimum ${policy.minNoticeDays} days advance notice required` });
      }
    }

    const year = fromDateObj.getUTCFullYear();

    // Check for time-punch conflicts
    const punchConflicts = await prisma.timePunch.findMany({
      where: {
        orgId, workerId: data.workerId,
        date: { gte: fromDateObj, lte: toDateObj },
        isAutoBreak: false
      },
      select: { id: true, date: true }
    });
    if (punchConflicts.length > 0) {
      return reply.code(400).send({
        error: 'Worker has time punches for these dates. Delete punches first or choose different dates.',
        conflictDates: [...new Set(punchConflicts.map(p => p.date.toISOString().split('T')[0]))]
      });
    }

    // If policy requires approval, create a leave request
    if (policy.requiresApproval && request.user.role !== 'ADMIN') {
      const leaveRequest = await prisma.leaveRequest.create({
        data: {
          orgId,
          workerId: data.workerId,
          policyId: data.policyId,
          fromDate: fromDateObj,
          toDate: toDateObj,
          days,
          halfDayType: data.halfDayType || null,
          reason: data.reason?.trim() || null,
          status: 'PENDING'
        }
      });

      return reply.code(201).send({
        success: true,
        mode: 'approval_required',
        request: leaveRequest
      });
    }

    // Direct mark: check balance and apply inside interactive transaction
    const shift = data.shift || worker.defaultShift || 'GENERAL';
    const isHalfDayLeave = isHalfDay;

    const txResult = await prisma.$transaction(async (tx) => {
      // Upsert balance to avoid P2002 race
      let balance = await tx.leaveBalance.upsert({
        where: { workerId_policyId_year: { workerId: data.workerId, policyId: data.policyId, year } },
        create: { orgId, workerId: data.workerId, policyId: data.policyId, year, balance: 0 },
        update: {}
      });

      // For PAID/SICK leave, check balance (UNPAID doesn't need balance)
      if (policy.type !== 'UNPAID' && balance.balance < days) {
        return { insufficient: true, available: balance.balance };
      }

      const newBalance = policy.type !== 'UNPAID' ? balance.balance - days : balance.balance;
      const newUsed = policy.type !== 'UNPAID' ? balance.totalUsed + days : balance.totalUsed;

      const updatedBalance = await tx.leaveBalance.update({
        where: { id: balance.id },
        data: { balance: newBalance, totalUsed: newUsed }
      });

      const transaction = await tx.leaveTransaction.create({
        data: {
          orgId,
          workerId: data.workerId,
          policyId: data.policyId,
          type: 'DEBIT',
          amount: -days,
          balanceAfter: newBalance,
          date: fromDateObj,
          reason: data.reason?.trim() || `Leave: ${data.fromDate} to ${toDate}`,
          createdById: request.user.id
        }
      });

      // Create attendance records for each leave day
      let dt = new Date(fromDateObj);
      while (dt <= toDateObj) {
        const dateObj = new Date(dt);
        await tx.attendance.upsert({
          where: { workerId_date_shift: { workerId: data.workerId, date: dateObj, shift } },
          create: {
            orgId,
            workerId: data.workerId,
            markedById: request.user.id,
            date: dateObj,
            shift,
            status: 'LEAVE',
            halfDayType: isHalfDayLeave ? data.halfDayType : null,
            note: data.reason?.trim() || null,
            source: 'admin'
          },
          update: {
            status: 'LEAVE',
            halfDayType: isHalfDayLeave ? data.halfDayType : null,
            note: data.reason?.trim() || null,
            markedById: request.user.id,
            source: request.user.role === 'SUPERVISOR' ? 'supervisor' : 'admin' // whose mark it now is (the admin's is locked for supervisors)
          }
        });
        dt.setDate(dt.getDate() + 1);
      }

      return { insufficient: false, updatedBalance, transaction, newBalance };
    });

    if (txResult.insufficient) {
      return reply.code(400).send({
        error: `Insufficient leave balance. Available: ${txResult.available}, Required: ${days}`
      });
    }

    // Audit
    prisma.auditLog.create({
      data: {
        orgId, actorType: request.user.role.toLowerCase(), actorId: request.user.id,
        action: 'leave_applied', entityType: 'LeaveBalance',
        ipAddress: request.ip || null, userAgent: request.headers['user-agent'] || null,
        newValue: { workerId: data.workerId, policyCode: policy.code, days, fromDate: data.fromDate, toDate, balanceAfter: txResult.newBalance }
      }
    }).catch(() => {});

    return {
      success: true,
      mode: 'direct',
      days,
      balance: txResult.updatedBalance,
      transaction: txResult.transaction
    };
  });

  // ═══════════════════════════════════════════════
  // LEAVE REQUESTS (Approval Workflow)
  // ═══════════════════════════════════════════════

  // ── List leave requests ──
  fastify.get('/leave/requests', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional(),
      workerId: z.string().uuid().optional(),
      limit: z.string().regex(/^\d+$/).optional(),
      offset: z.string().regex(/^\d+$/).optional()
    });

    const query = schema.parse(request.query);
    const where = { orgId };
    if (query.status) where.status = query.status;
    if (query.workerId) where.workerId = query.workerId;

    // Supervisors only see requests for workers on their rosters
    if (request.user.role === 'SUPERVISOR') {
      const rosterWorkerIds = await prisma.dutyRosterWorker.findMany({
        where: { roster: { supervisorId: request.user.id } },
        select: { workerId: true },
        distinct: ['workerId']
      });
      where.workerId = { in: rosterWorkerIds.map(r => r.workerId) };
    }

    const [requests, total] = await Promise.all([
      prisma.leaveRequest.findMany({
        where,
        include: {
          worker: { select: { id: true, name: true, employeeId: true } },
          policy: { select: { id: true, name: true, code: true, type: true } },
          reviewedBy: { select: { id: true, name: true } }
        },
        orderBy: { createdAt: 'desc' },
        take: Math.min(parseInt(query.limit || '50'), 200),
        skip: parseInt(query.offset || '0')
      }),
      prisma.leaveRequest.count({ where })
    ]);

    return { requests, total };
  });

  // ── Approve/reject a leave request (Admin only) ──
  fastify.patch('/leave/requests/:id/review', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can review leave requests' });
    }
    const orgId = request.user.orgId;
    const { id } = request.params;

    const schema = z.object({
      action: z.enum(['APPROVED', 'REJECTED']),
      note: z.string().max(500).optional()
    });

    const data = schema.parse(request.body);

    const leaveReq = await prisma.leaveRequest.findFirst({
      where: { id, orgId, status: 'PENDING' },
      include: { policy: true, worker: true }
    });
    if (!leaveReq) return reply.code(404).send({ error: 'Pending leave request not found' });

    // REJECTION: simple status update, no balance/attendance changes
    if (data.action === 'REJECTED') {
      const updated = await prisma.leaveRequest.update({
        where: { id },
        data: {
          status: 'REJECTED',
          reviewedById: request.user.id,
          reviewedAt: new Date(),
          reviewNote: data.note?.trim() || null
        }
      });

      prisma.auditLog.create({
        data: {
          orgId, actorType: 'admin', actorId: request.user.id,
          action: 'leave_request_rejected', entityType: 'LeaveRequest', entityId: id,
          ipAddress: request.ip || null, userAgent: request.headers['user-agent'] || null,
          newValue: { workerId: leaveReq.workerId, days: leaveReq.days, action: 'REJECTED' }
        }
      }).catch(() => {});

      return { success: true, request: updated };
    }

    // APPROVAL: everything inside one interactive transaction to prevent race conditions
    const txResult = await prisma.$transaction(async (tx) => {
      // Re-check status inside transaction (prevents double-approval race)
      const freshReq = await tx.leaveRequest.findUnique({ where: { id } });
      if (!freshReq || freshReq.status !== 'PENDING') {
        return { alreadyProcessed: true };
      }

      const year = leaveReq.fromDate.getUTCFullYear();
      const shift = leaveReq.worker.defaultShift || 'GENERAL';

      // Upsert balance to avoid P2002 race on first-ever leave
      let balance = await tx.leaveBalance.upsert({
        where: { workerId_policyId_year: { workerId: leaveReq.workerId, policyId: leaveReq.policyId, year } },
        create: { orgId, workerId: leaveReq.workerId, policyId: leaveReq.policyId, year, balance: 0 },
        update: {}
      });

      // Check balance for non-UNPAID
      if (leaveReq.policy.type !== 'UNPAID' && balance.balance < leaveReq.days) {
        return { insufficient: true, available: balance.balance };
      }

      const newBalance = leaveReq.policy.type !== 'UNPAID' ? balance.balance - leaveReq.days : balance.balance;
      const newUsed = leaveReq.policy.type !== 'UNPAID' ? balance.totalUsed + leaveReq.days : balance.totalUsed;

      // Update request status inside transaction
      const updated = await tx.leaveRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          reviewedById: request.user.id,
          reviewedAt: new Date(),
          reviewNote: data.note?.trim() || null
        }
      });

      await tx.leaveBalance.update({
        where: { id: balance.id },
        data: { balance: newBalance, totalUsed: newUsed }
      });

      await tx.leaveTransaction.create({
        data: {
          orgId,
          workerId: leaveReq.workerId,
          policyId: leaveReq.policyId,
          type: 'DEBIT',
          amount: -leaveReq.days,
          balanceAfter: newBalance,
          date: leaveReq.fromDate,
          reason: `Approved request: ${leaveReq.fromDate.toISOString().split('T')[0]} to ${leaveReq.toDate.toISOString().split('T')[0]}`,
          requestId: id,
          createdById: request.user.id
        }
      });

      // Create attendance records
      let dt = new Date(leaveReq.fromDate);
      while (dt <= leaveReq.toDate) {
        const dateObj = new Date(dt);
        await tx.attendance.upsert({
          where: { workerId_date_shift: { workerId: leaveReq.workerId, date: dateObj, shift } },
          create: {
            orgId,
            workerId: leaveReq.workerId,
            markedById: request.user.id,
            date: dateObj,
            shift,
            status: 'LEAVE',
            halfDayType: leaveReq.halfDayType || null,
            note: leaveReq.reason || null,
            source: 'admin'
          },
          update: {
            status: 'LEAVE',
            halfDayType: leaveReq.halfDayType || null,
            markedById: request.user.id,
            source: 'admin' // an approved leave is the admin's mark (locked for supervisors)
          }
        });
        dt.setDate(dt.getDate() + 1);
      }

      return { insufficient: false, updated };
    });

    if (txResult.alreadyProcessed) {
      return reply.code(409).send({ error: 'This leave request has already been processed' });
    }
    if (txResult.insufficient) {
      return reply.code(400).send({ error: `Insufficient leave balance. Available: ${txResult.available}, Required: ${leaveReq.days}` });
    }

    // Audit
    prisma.auditLog.create({
      data: {
        orgId, actorType: 'admin', actorId: request.user.id,
        action: 'leave_request_approved', entityType: 'LeaveRequest', entityId: id,
        ipAddress: request.ip || null, userAgent: request.headers['user-agent'] || null,
        newValue: { workerId: leaveReq.workerId, days: leaveReq.days, action: 'APPROVED' }
      }
    }).catch(() => {});

    return { success: true, request: txResult.updated };
  });

  // ── Cancel a leave request (only if PENDING) ──
  fastify.delete('/leave/requests/:id', async (request, reply) => {
    const orgId = request.user.orgId;
    const { id } = request.params;

    const leaveReq = await prisma.leaveRequest.findFirst({
      where: { id, orgId, status: 'PENDING' }
    });
    if (!leaveReq) return reply.code(404).send({ error: 'Pending leave request not found' });

    await prisma.leaveRequest.update({
      where: { id },
      data: { status: 'CANCELLED' }
    });

    return { success: true };
  });

  // ═══════════════════════════════════════════════
  // LEAVE TRANSACTIONS (Audit Log)
  // ═══════════════════════════════════════════════

  // ── Get leave transactions ──
  fastify.get('/leave/transactions', async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      workerId: z.string().uuid().optional(),
      policyId: z.string().uuid().optional(),
      limit: z.string().regex(/^\d+$/).optional(),
      offset: z.string().regex(/^\d+$/).optional()
    });

    const query = schema.parse(request.query);
    const where = { orgId };
    if (query.workerId) where.workerId = query.workerId;
    if (query.policyId) where.policyId = query.policyId;

    const [transactions, total] = await Promise.all([
      prisma.leaveTransaction.findMany({
        where,
        include: {
          worker: { select: { id: true, name: true, employeeId: true } },
          policy: { select: { id: true, name: true, code: true } }
        },
        orderBy: { createdAt: 'desc' },
        take: Math.min(parseInt(query.limit || '50'), 200),
        skip: parseInt(query.offset || '0')
      }),
      prisma.leaveTransaction.count({ where })
    ]);

    return { transactions, total };
  });

  // ═══════════════════════════════════════════════
  // LEAVE ACCRUAL (Monthly/Yearly Credit)
  // ═══════════════════════════════════════════════

  // ── Trigger accrual (cron or manual) ──
  fastify.post('/leave/accrue', async (request, reply) => {
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Only admins can trigger accrual' });
    }
    const orgId = request.user.orgId;

    const schema = z.object({
      policyId: z.string().uuid().optional(), // If omitted, accrue all active policies
      month: z.number().int().min(1).max(12).optional(),
      year: z.number().int().optional()
    });

    const data = schema.parse(request.body || {});
    const now = new Date();
    const month = data.month || (now.getMonth() + 1);
    const year = data.year || now.getFullYear();

    // Get applicable policies
    const policyWhere = { orgId, isActive: true, accrualMode: { not: 'none' } };
    if (data.policyId) policyWhere.id = data.policyId;

    const policies = await prisma.leavePolicy.findMany({ where: policyWhere });

    // Get all active workers
    const workers = await prisma.worker.findMany({
      where: { orgId, isActive: true },
      select: { id: true, type: true }
    });

    let credited = 0;
    const reason = `Monthly accrual — ${['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month]} ${year}`;

    for (const policy of policies) {
      if (policy.accrualMode === 'monthly' || (policy.accrualMode === 'yearly' && month === 1)) {
        // Filter workers by applicableTo
        const applicableWorkers = workers.filter(w => {
          if (policy.applicableTo === 'ALL') return true;
          if (policy.applicableTo === 'WORKERS') return w.type === 'WORKER';
          if (policy.applicableTo === 'SUPERVISORS') return w.type === 'SUPERVISOR';
          return true;
        });

        const amount = policy.accrualAmount;
        if (amount <= 0) continue;

        for (const worker of applicableWorkers) {
          // Get or create balance
          let balance = await prisma.leaveBalance.findUnique({
            where: { workerId_policyId_year: { workerId: worker.id, policyId: policy.id, year } }
          });

          if (!balance) {
            balance = await prisma.leaveBalance.create({
              data: { orgId, workerId: worker.id, policyId: policy.id, year, balance: 0 }
            });
          }

          let creditAmount = amount;

          // Cap at maxBalance if configured
          if (policy.maxBalance != null) {
            const remainingCap = policy.maxBalance - balance.balance;
            creditAmount = Math.min(creditAmount, Math.max(0, remainingCap));
          }

          if (creditAmount <= 0) continue;

          const newBalance = balance.balance + creditAmount;

          await prisma.$transaction([
            prisma.leaveBalance.update({
              where: { id: balance.id },
              data: {
                balance: newBalance,
                totalCredited: balance.totalCredited + creditAmount
              }
            }),
            prisma.leaveTransaction.create({
              data: {
                orgId,
                workerId: worker.id,
                policyId: policy.id,
                type: 'CREDIT',
                amount: creditAmount,
                balanceAfter: newBalance,
                reason,
                createdById: request.user.id
              }
            })
          ]);

          credited++;
        }
      }
    }

    return { success: true, credited, policiesProcessed: policies.length };
  });
}

module.exports = leaveRoutes;

'use strict';

const bcrypt = require('bcrypt');
const QRCode = require('qrcode');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { newHospitalSettings, indiaMonth } = require('../services/settings');
const { setHospitalOffDays } = require('../services/weekly-offs');
const { offDaysOf } = require('../services/attendance-calendar');
const { joinDate } = require('../lib/join-date');
const { auditCtx } = require('../lib/audit');
const { BCRYPT_COST, passwordSchema } = require('../lib/security');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { encryptWorkerPII, decryptWorkerPII, encryptField, decryptField } = require('../lib/crypto');
const { bulkDeleteByPrefix } = require('../lib/r2');
const { isUnsafeSvg, UNSAFE_SVG_ERROR, replaceOrgLogo } = require('../lib/org-logo');
const { APP_URL } = require('../config/env');
const { MAX_IMAGE_UPLOAD_BYTES, MAX_IMAGE_UPLOAD_MB } = require('../lib/upload-limits');
const { redactAuditValue } = require('../lib/redact');

// A hospital's address is /<slug>: never one of the app's own top-level paths (M62). The app's
// routes and public/ folders, plus "images" (stored photo paths start /images/). Kept complete
// by test/reserved-slugs.test.js. Hospitals that already have one are left as they are.
const RESERVED_SLUGS = new Set([
  'api', 'health', 's', 'scan', 'a', 'review', 'privacy', 'terms', 'superadmin-login', 'superadmin-dashboard',
  'css', 'js', 'images'
]);
const reservedSlugError = (slug) => ({ error: 'The address "' + slug + '" is used by the app itself. Choose a different one.', code: 'SLUG_RESERVED' });

async function superadminRoutes(fastify, opts) {
  fastify.addHook('preHandler', authenticateJWT);
  fastify.addHook('preHandler', requireRole('SUPER_ADMIN'));

  // === Organizations ===

  fastify.get('/superadmin/organizations', async (request) => {
    const { status, search } = request.query;
    const where = {};
    if (status) where.status = status;
    if (search) where.name = { contains: search, mode: 'insensitive' };

    return prisma.organization.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, name: true, slug: true, type: true, address: true, phone: true, email: true,
        logoUrl: true, status: true, enabledModules: true, attendanceMode: true, weeklyOffDays: true, presentThreshold: true, halfDayThreshold: true,
        aiEnabled: true, aiProvider: true, aiModel: true,
        nabhEnabled: true,
        createdAt: true, updatedAt: true,
        _count: { select: { users: true, workers: true, locations: true } }
      }
    });
  });

  // The stored AI key never goes back to the page (it reads only the id from these answers).
  const withoutAiKey = (org) => { const answer = { ...org }; delete answer.aiApiKey; return answer; };

  fastify.post('/superadmin/organizations', async (request, reply) => {
    const VALID_MODULES = ['hk', 'ele', 'civil', 'asset', 'complaints', 'nursing'];
    const schema = z.object({
      name: z.string().min(1).max(200).trim(),
      slug: z.string().min(1).max(50).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase letters, numbers, and hyphens only').optional(),
      type: z.string().max(50).optional(),
      address: z.string().max(500).optional(),
      phone: z.string().max(20).optional(),
      // The rest is checked as the edit route below checks it: one form sends both (BUGS.md G1).
      email: z.string().email().max(200).optional().or(z.literal('')),
      enabledModules: z.array(z.enum(VALID_MODULES)).min(1).optional(),
      attendanceMode: z.enum(['off', 'basic', 'semi', 'advanced']).optional(),
      weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
      presentThreshold: z.number().min(0).max(1).optional(),
      halfDayThreshold: z.number().min(0).max(1).optional(),
      nabhEnabled: z.boolean().optional()
    });

    const data = schema.parse(request.body);
    if (data.email === '') data.email = null;
    if (!data.enabledModules) data.enabledModules = ['hk'];

    // Use provided slug or auto-generate from name
    let slug = data.slug || data.name.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').substring(0, 50);
    if (!slug) slug = 'org-' + Date.now().toString(36).slice(-6);
    if (RESERVED_SLUGS.has(slug)) return reply.code(400).send(reservedSlugError(slug));
    // Ensure uniqueness
    const existing = await prisma.organization.findUnique({ where: { slug } });
    if (existing) return reply.code(409).send({ error: 'Slug "' + slug + '" is already taken. Choose a different one.' });
    data.slug = slug;

    // New hospitals start with the settings meant for them (services/settings.js).
    const org = await prisma.organization.create({ data: { ...data, settings: { create: newHospitalSettings() } } });

    await prisma.auditLog.create({
      data: {
        orgId: org.id,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'organization_created',
        entityType: 'Organization',
        entityId: org.id,
        newValue: data
      }
    });

    return withoutAiKey(org);
  });

  fastify.patch('/superadmin/organizations/:id', async (request, reply) => {
    const { id } = request.params;
    const VALID_MODULES = ['hk', 'ele', 'civil', 'asset', 'complaints', 'nursing'];
    const schema = z.object({
      name: z.string().min(1).max(200).trim().optional(),
      slug: z.string().min(1).max(50).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase letters, numbers, and hyphens (no leading/trailing hyphens)').optional(),
      type: z.string().max(50).optional(),
      address: z.string().max(500).optional(),
      phone: z.string().max(20).optional(),
      email: z.string().email().max(200).optional().or(z.literal('')),
      status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
      enabledModules: z.array(z.enum(VALID_MODULES)).min(1).optional(),
      attendanceMode: z.enum(['off', 'basic', 'semi', 'advanced']).optional(),
      weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
      presentThreshold: z.number().min(0).max(1).optional(),
      halfDayThreshold: z.number().min(0).max(1).optional(),
      nabhEnabled: z.boolean().optional()
    });

    const data = schema.parse(request.body);
    if (data.email === '') data.email = null;

    const existing = await prisma.organization.findUnique({ where: { id } });
    if (!existing || (existing.status === 'DELETED' && !data.status)) {
      return reply.code(404).send({ error: 'Organization not found' });
    }
    // A deleted hospital was only switched off and hidden (nothing purges it): naming a status restores it.
    if (existing.status === 'DELETED') Object.assign(data, { deletedAt: null, purgeAfter: null });

    // If slug is being changed, check uniqueness
    if (data.slug && data.slug !== existing.slug) {
      if (RESERVED_SLUGS.has(data.slug)) return reply.code(400).send(reservedSlugError(data.slug));
      const slugTaken = await prisma.organization.findUnique({ where: { slug: data.slug } });
      if (slugTaken) return reply.code(409).send({ error: 'Slug "' + data.slug + '" is already taken.' });
    }

    // Weekly off days start with this month: the months before keep theirs (services/weekly-offs.js).
    const updated = await prisma.$transaction(async (tx) => {
      // Only when the days differ from the ones this form loaded (the hospital record): an old
      // page sends them with every save, and that must not disturb a change waiting for next month.
      if (data.weeklyOffDays && offDaysOf(data.weeklyOffDays).join() !== offDaysOf(existing.weeklyOffDays).join()) {
        await setHospitalOffDays(tx, { orgId: id, days: data.weeklyOffDays, month: indiaMonth(), actor: request.user, ctx: auditCtx(request) });
      }
      return tx.organization.update({ where: { id }, data });
    });

    await prisma.auditLog.create({
      data: {
        orgId: id,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'organization_updated',
        entityType: 'Organization',
        entityId: id,
        oldValue: { name: existing.name, status: existing.status },
        newValue: data
      }
    });

    return withoutAiKey(updated);
  });

  fastify.delete('/superadmin/organizations/:id', async (request, reply) => {
    const { id } = request.params;

    const org = await prisma.organization.findUnique({ where: { id } });
    if (!org || org.status === 'DELETED') {
      return reply.code(404).send({ error: 'Organization not found' });
    }

    await prisma.organization.update({
      where: { id },
      data: {
        status: 'DELETED',
        deletedAt: new Date(),
        purgeAfter: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      }
    });

    await prisma.auditLog.create({
      data: {
        orgId: id,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'organization_deleted',
        entityType: 'Organization',
        entityId: id
      }
    });

    return { success: true, message: 'Organization soft-deleted' };
  });

  // === Organization Logo Upload ===
  fastify.post('/superadmin/organizations/:id/logo', async (request, reply) => {
    const { id } = request.params;
    const org = await prisma.organization.findUnique({ where: { id }, select: { id: true, status: true, logoUrl: true } });
    if (!org || org.status === 'DELETED') return reply.code(404).send({ error: 'Organization not found' });

    if (!request.isMultipart()) return reply.code(400).send({ error: 'Multipart form data required' });

    const file = request.body.file;
    if (!file || !file.mimetype) return reply.code(400).send({ error: 'No file uploaded' });

    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml'];
    if (!allowed.includes(file.mimetype)) return reply.code(400).send({ error: 'Only JPEG, PNG, WebP, GIF or SVG allowed' });

    const buffer = await file.toBuffer();
    if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) return reply.code(400).send({ error: 'File too large (' + MAX_IMAGE_UPLOAD_MB + ' MB max)' });
    if (isUnsafeSvg(file.mimetype, buffer)) return reply.code(400).send({ error: UNSAFE_SVG_ERROR });

    const logoPath = await replaceOrgLogo({ orgId: id, buffer, mimetype: file.mimetype });

    await prisma.auditLog.create({
      data: { orgId: id, actorType: 'super_admin', actorId: request.user.id, action: 'organization_logo_updated', entityType: 'Organization', entityId: id }
    });

    return { logoUrl: logoPath };
  });

  // === Admin Users ===

  fastify.post('/superadmin/organizations/:orgId/admins', async (request, reply) => {
    const { orgId } = request.params;

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org || org.status !== 'ACTIVE') {
      return reply.code(404).send({ error: 'Organization not found or not active' });
    }

    const schema = z.object({
      name: z.string().min(1).max(100).trim(),
      email: z.string().email().max(200),
      phone: z.string().max(20).optional(),
      password: passwordSchema
    });

    const data = schema.parse(request.body);
    const normalizedEmail = data.email.toLowerCase().trim();

    const existing = await prisma.user.findUnique({
      where: { orgId_email: { orgId, email: normalizedEmail } }
    });
    if (existing) {
      return reply.code(409).send({ error: 'A user with this email already exists in this organization' });
    }

    const passwordHash = await bcrypt.hash(data.password, BCRYPT_COST);

    const admin = await prisma.user.create({
      data: {
        orgId,
        name: data.name,
        email: normalizedEmail,
        phone: data.phone || null,
        passwordHash,
        role: 'ADMIN',
        mustChangePassword: true // the owner typed it: the admin chooses their own at first sign-in (M35)
      },
      select: { id: true, name: true, email: true, phone: true, role: true, orgId: true, createdAt: true }
    });

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'admin_created',
        entityType: 'User',
        entityId: admin.id,
        newValue: { name: admin.name, email: admin.email }
      }
    });

    return admin;
  });

  fastify.get('/superadmin/users', async (request) => {
    const { orgId, role } = request.query;
    const where = {};
    if (orgId) where.orgId = orgId;
    if (role) where.role = role;

    return prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, name: true, email: true, phone: true, role: true,
        orgId: true, isActive: true, createdAt: true,
        org: { select: { id: true, name: true } }
      }
    });
  });

  fastify.patch('/superadmin/users/:id', async (request, reply) => {
    const { id } = request.params;
    const schema = z.object({
      name: z.string().min(1).max(100).trim().optional(),
      phone: z.string().max(20).optional(),
      email: z.string().email().max(200).optional(),
      isActive: z.boolean().optional(),
      orgId: z.string().uuid().optional(),
      confirmTransfer: z.boolean().optional() // must be true to move the user to another hospital
    });

    const { confirmTransfer, ...data } = schema.parse(request.body);
    if (data.email) data.email = data.email.toLowerCase().trim();

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: 'User not found' });

    // The owner's own row: switched off or tied to a hospital, nobody can sign in as owner again
    // (key sign-in needs an active super admin; bootstrap refuses once one exists).
    if (user.role === 'SUPER_ADMIN' && (data.isActive === false || data.orgId)) {
      return reply.code(400).send({ error: 'The super admin account cannot be switched off or moved to a hospital.', code: 'SUPER_ADMIN_PROTECTED' });
    }

    // Moving a user to another hospital is never a side effect of saving the form (bug S3).
    if (data.orgId && data.orgId !== user.orgId) {
      if (user.role === 'SUPERVISOR') {
        return reply.code(400).send({ error: 'A supervisor cannot be moved to another hospital: their staff record and attendance stay with their hospital. Create a new supervisor there instead.', code: 'SUPERVISOR_NOT_MOVED' });
      }
      if (confirmTransfer !== true) {
        return reply.code(400).send({ error: 'This would move the user to another hospital. Confirm the move to continue.', code: 'CONFIRM_TRANSFER' });
      }
    }

    // If changing org, validate the target org exists and is active
    const targetOrgId = data.orgId || user.orgId;
    if (data.orgId && data.orgId !== user.orgId) {
      const targetOrg = await prisma.organization.findUnique({ where: { id: data.orgId } });
      if (!targetOrg || targetOrg.status !== 'ACTIVE') {
        return reply.code(400).send({ error: 'Target organization not found or not active' });
      }
    }

    // If changing email or org, check uniqueness within the target org
    const emailToCheck = data.email || user.email;
    const emailChanged = data.email && data.email !== user.email;
    const orgChanged = data.orgId && data.orgId !== user.orgId;
    if ((emailChanged || orgChanged) && targetOrgId) {
      const dup = await prisma.user.findUnique({
        where: { orgId_email: { orgId: targetOrgId, email: emailToCheck } }
      });
      if (dup && dup.id !== id) return reply.code(409).send({ error: 'Email already in use in the target organization' });
    }

    const updated = await prisma.user.update({
      where: { id },
      data,
      select: { id: true, name: true, email: true, phone: true, role: true, isActive: true, orgId: true }
    });

    const oldValue = { name: user.name, email: user.email };
    if (orgChanged) oldValue.orgId = user.orgId;

    await prisma.auditLog.create({
      data: {
        orgId: targetOrgId,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: orgChanged ? 'user_transferred' : 'user_updated',
        entityType: 'User',
        entityId: id,
        oldValue,
        newValue: data
      }
    });

    return updated;
  });

  fastify.patch('/superadmin/users/:id/password', async (request, reply) => {
    const { id } = request.params;
    const schema = z.object({
      password: passwordSchema
    });

    const { password } = schema.parse(request.body);

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: 'User not found' });

    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    // A hospital user given a password by the owner chooses their own at the next sign-in (M35).
    await prisma.user.update({ where: { id }, data: { passwordHash, tokenInvalidBefore: new Date(), mustChangePassword: user.role !== 'SUPER_ADMIN' } });

    await prisma.auditLog.create({
      data: {
        orgId: user.orgId,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'password_reset',
        entityType: 'User',
        entityId: id
      }
    });

    return { success: true, message: 'Password updated' };
  });

  // === Supervisor Management (SuperAdmin can create/manage supervisors for any org) ===

  fastify.post('/superadmin/organizations/:orgId/supervisors', async (request, reply) => {
    const { orgId } = request.params;

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org || org.status !== 'ACTIVE') {
      return reply.code(404).send({ error: 'Organization not found or not active' });
    }

    const schema = z.object({
      name: z.string().min(1).max(100).trim(),
      email: z.string().email().max(200),
      phone: z.string().max(20).optional(),
      password: passwordSchema
    });

    const data = schema.parse(request.body);
    const normalizedEmail = data.email.toLowerCase().trim();

    const existing = await prisma.user.findUnique({
      where: { orgId_email: { orgId, email: normalizedEmail } }
    });
    if (existing) return reply.code(409).send({ error: 'A user with this email already exists in this organization' });

    const passwordHash = await bcrypt.hash(data.password, BCRYPT_COST);

    const supervisor = await prisma.user.create({
      data: { orgId, name: data.name, email: normalizedEmail, phone: data.phone || null, passwordHash, role: 'SUPERVISOR', mustChangePassword: true },
      select: { id: true, name: true, email: true, phone: true, role: true, orgId: true, createdAt: true }
    });

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'supervisor_created',
        entityType: 'User',
        entityId: supervisor.id,
        newValue: { name: supervisor.name, email: supervisor.email }
      }
    });

    // Auto-create linked Worker record for supervisor attendance tracking
    await prisma.worker.create({
      data: {
        orgId,
        linkedUserId: supervisor.id,
        type: 'SUPERVISOR',
        name: data.name,
        phone: data.phone || null,
        email: normalizedEmail,
        designation: 'Supervisor',
        dateOfJoin: joinDate()
      }
    });

    return supervisor;
  });

  // === Worker Management (SuperAdmin can manage workers for any org) ===

  fastify.get('/superadmin/organizations/:orgId/workers', async (request, reply) => {
    const { orgId } = request.params;
    const rows = await prisma.worker.findMany({
      where: { orgId },
      orderBy: { name: 'asc' },
      select: {
        id: true, employeeId: true, name: true, phone: true, email: true,
        department: true, designation: true, gender: true, dateOfJoin: true,
        isActive: true, createdAt: true
      }
    });
    // Prisma's _count counts every hospital's cleanings on each call (load check): count only these workers.
    const counts = new Map((await prisma.$queryRaw`
      SELECT "B" AS id, COUNT(*)::int AS n FROM "_CleaningRecordToWorker"
      WHERE "B" = ANY(${rows.map(w => w.id)}) GROUP BY "B"`).map(c => [c.id, c.n]));
    return rows.map(w => ({ ...w, _count: { cleaningRecords: counts.get(w.id) || 0 } }));
  });

  fastify.post('/superadmin/organizations/:orgId/workers', async (request, reply) => {
    const { orgId } = request.params;

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org || org.status !== 'ACTIVE') {
      return reply.code(404).send({ error: 'Organization not found or not active' });
    }

    const schema = z.object({
      employeeId: z.string().max(50).optional(),
      name: z.string().min(1).max(100).trim(),
      phone: z.string().max(20).optional(),
      email: z.string().email().max(200).optional().or(z.literal('')), // the form sends '' for none
      address: z.string().max(500).optional(),
      department: z.string().max(100).optional(),
      designation: z.string().max(100).optional(),
      dateOfBirth: z.string().optional(),
      dateOfJoin: z.string().optional(),
      gender: z.enum(['Male', 'Female', 'Other']).optional(),
      bloodGroup: z.string().max(10).optional(),
      aadharNo: z.string().max(20).optional(),
      notes: z.string().max(1000).optional()
    });

    const data = schema.parse(request.body);

    // Check duplicate name (scoped to WORKER type)
    const dupName = await prisma.worker.findFirst({ where: { orgId, name: data.name, type: 'WORKER' } });
    if (dupName) return reply.code(409).send({ error: 'A worker with this name already exists in this organization' });

    // Check duplicate employeeId (scoped to WORKER type)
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
      notes: data.notes || null
    };
    encryptWorkerPII(workerData);

    const worker = await prisma.worker.create({ data: workerData });

    await prisma.auditLog.create({
      data: {
        orgId,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'worker_created',
        entityType: 'Worker',
        entityId: worker.id,
        newValue: { name: worker.name, employeeId: worker.employeeId }
      }
    });

    return decryptWorkerPII(worker);
  });

  fastify.patch('/superadmin/workers/:id', async (request, reply) => {
    const { id } = request.params;

    const worker = await prisma.worker.findUnique({ where: { id } });
    if (!worker) return reply.code(404).send({ error: 'Worker not found' });

    const schema = z.object({
      employeeId: z.string().max(50).optional(),
      name: z.string().min(1).max(100).trim().optional(),
      phone: z.string().max(20).optional(),
      email: z.string().email().max(200).optional().or(z.literal('')),
      address: z.string().max(500).optional(),
      department: z.string().max(100).optional(),
      designation: z.string().max(100).optional(),
      dateOfBirth: z.string().optional().nullable(),
      dateOfJoin: z.string().optional().nullable(),
      gender: z.enum(['Male', 'Female', 'Other']).optional().nullable(),
      bloodGroup: z.string().max(10).optional(),
      aadharNo: z.string().max(20).optional(),
      notes: z.string().max(1000).optional(),
      isActive: z.boolean().optional()
    });

    const data = schema.parse(request.body);

    // Check duplicate name (scoped to WORKER type, exclude self)
    if (data.name && data.name !== worker.name) {
      const dup = await prisma.worker.findFirst({ where: { orgId: worker.orgId, name: data.name, type: 'WORKER', id: { not: id } } });
      if (dup) return reply.code(409).send({ error: 'A worker with this name already exists' });
    }

    // Check duplicate employeeId (scoped to WORKER type, exclude self)
    if (data.employeeId && data.employeeId !== worker.employeeId) {
      const dup = await prisma.worker.findFirst({ where: { orgId: worker.orgId, employeeId: data.employeeId, type: 'WORKER', id: { not: id } } });
      if (dup) return reply.code(409).send({ error: 'A worker with this employee ID already exists' });
    }

    if (data.email === '') data.email = null;
    // No employee ID is null, not '': a hospital allows each ID once, so a second '' was a "Duplicate entry".
    if (data.employeeId === '') data.employeeId = null;
    if (data.dateOfBirth) data.dateOfBirth = new Date(data.dateOfBirth);
    if (data.dateOfJoin) data.dateOfJoin = new Date(data.dateOfJoin);

    encryptWorkerPII(data);

    const updated = await prisma.worker.update({ where: { id }, data });
    return decryptWorkerPII(updated);
  });

  // === System Analytics (cross-org stats for SuperAdmin) ===

  fastify.get('/superadmin/analytics', async (request) => {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [
      totalOrgs,
      activeOrgs,
      totalAdmins,
      totalSupervisors,
      totalWorkers,
      totalLocations,
      totalRecords,
      todayRecords,
      totalImages,
      totalTickets,
      openTickets
    ] = await Promise.all([
      prisma.organization.count({ where: { status: { not: 'DELETED' } } }),
      prisma.organization.count({ where: { status: 'ACTIVE' } }),
      prisma.user.count({ where: { role: 'ADMIN', isActive: true } }),
      prisma.user.count({ where: { role: 'SUPERVISOR', isActive: true } }),
      prisma.worker.count({ where: { isActive: true } }),
      prisma.location.count({ where: { isActive: true } }),
      prisma.cleaningRecord.count(),
      prisma.cleaningRecord.count({ where: { cleanedAt: { gte: todayStart } } }),
      prisma.cleaningImage.count(),
      prisma.ticket.count(),
      prisma.ticket.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } })
    ]);

    // Daily cleaning activity for last 7 days
    const last7Days = new Date();
    last7Days.setDate(last7Days.getDate() - 7);
    last7Days.setHours(0, 0, 0, 0);

    const dailyTrend = await prisma.$queryRaw`
      SELECT DATE("cleanedAt") as date, COUNT(*)::int as count
      FROM "CleaningRecord"
      WHERE "cleanedAt" >= ${last7Days}
      GROUP BY DATE("cleanedAt")
      ORDER BY date ASC
    `;

    const recordsLast7Days = (dailyTrend || []).reduce((sum, d) => sum + d.count, 0);

    return {
      totalOrgs, activeOrgs, totalAdmins, totalSupervisors, totalWorkers, totalLocations,
      totalRecords, todayRecords, totalImages, totalTickets, openTickets,
      totalQrScans: totalRecords,
      recordsLast7Days,
      avgImagesPerRecord: totalRecords > 0 ? (totalImages / totalRecords).toFixed(1) : '0',
      dailyTrend: (dailyTrend || []).map(d => ({ date: d.date, count: d.count }))
    };
  });

  // Per-org breakdown
  fastify.get('/superadmin/analytics/orgs', async (request) => {
    const orgs = await prisma.organization.findMany({
      where: { status: { not: 'DELETED' } },
      select: {
        id: true, name: true, status: true,
        _count: {
          select: { users: true, workers: true, locations: true, cleaningRecords: true, tickets: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Get image counts per org
    const imageCounts = await prisma.$queryRaw`
      SELECT cr."orgId", COUNT(ci.id)::int as "imageCount"
      FROM "CleaningImage" ci
      JOIN "CleaningRecord" cr ON ci."cleaningRecordId" = cr.id
      GROUP BY cr."orgId"
    `;
    const imageMap = new Map((imageCounts || []).map(r => [r.orgId, r.imageCount]));

    return orgs.map(o => ({
      ...o,
      imageCount: imageMap.get(o.id) || 0
    }));
  });

  // Per-org worker performance (SuperAdmin can view worker analytics for any org)
  fastify.get('/superadmin/analytics/orgs/:orgId/workers', async (request) => {
    const { orgId } = request.params;

    const workers = await prisma.worker.findMany({
      where: { orgId },
      select: {
        id: true, employeeId: true, name: true, isActive: true,
        cleaningRecords: {
          select: { cleanedAt: true, _count: { select: { images: true } } },
          orderBy: { cleanedAt: 'desc' }
        }
      },
      orderBy: { name: 'asc' }
    });

    return workers.map(w => ({
      id: w.id,
      employeeId: w.employeeId,
      name: w.name,
      isActive: w.isActive,
      totalRecords: w.cleaningRecords.length,
      totalImages: w.cleaningRecords.reduce((s, r) => s + r._count.images, 0),
      lastCleaningAt: w.cleaningRecords[0]?.cleanedAt || null
    }));
  });

  // === Audit Logs ===
  fastify.get('/superadmin/audit-logs', async (request) => {
    const { orgId, action, actorId, limit, offset } = request.query;
    const where = {};
    if (orgId) where.orgId = orgId;
    if (action) where.action = { contains: action, mode: 'insensitive' };
    if (actorId) where.actorId = actorId;

    const take = Math.min(parseInt(limit) || 50, 200);
    const skip = parseInt(offset) || 0;

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
        skip,
        include: {
          org: { select: { name: true } }
        }
      }),
      prisma.auditLog.count({ where })
    ]);

    // Resolve actor names
    const actorIds = [...new Set(logs.filter(l => l.actorId).map(l => l.actorId))];
    const actors = actorIds.length > 0
      ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true, email: true, role: true } })
      : [];
    const actorMap = new Map(actors.map(a => [a.id, a]));

    return {
      logs: logs.map(l => ({
        ...l,
        // Redacted on read: older api_error rows stored full URLs incl. ?token=<JWT>.
        oldValue: redactAuditValue(l.oldValue),
        newValue: redactAuditValue(l.newValue),
        actorName: l.actorId ? (actorMap.get(l.actorId)?.name || 'Unknown') : l.actorType,
        actorRole: l.actorId ? (actorMap.get(l.actorId)?.role || null) : null,
        orgName: l.org?.name || null
      })),
      total,
      limit: take,
      offset: skip
    };
  });

  // === Login QR Code Generator (for superadmin) ===
  const VALID_MODULES_QR = ['hk', 'ele', 'civil', 'asset', 'complaints', 'nursing'];
  const VALID_ROLES_QR = ['admin', 'supervisor'];

  fastify.get('/superadmin/organizations/:id/login-qr', async (request, reply) => {
    const { id } = request.params;
    const { mod, role } = request.query;

    if (!mod || VALID_MODULES_QR.indexOf(mod) === -1) {
      return reply.code(400).send({ error: 'Invalid module. Must be one of: ' + VALID_MODULES_QR.join(', ') });
    }
    if (!role || VALID_ROLES_QR.indexOf(role) === -1) {
      return reply.code(400).send({ error: 'Invalid role. Must be admin or supervisor' });
    }

    const org = await prisma.organization.findUnique({
      where: { id },
      select: { slug: true, enabledModules: true, status: true }
    });
    if (!org) return reply.code(404).send({ error: 'Organization not found' });
    if (!org.slug) return reply.code(400).send({ error: 'Organization has no slug configured' });

    const enabledMods = org.enabledModules || ['hk'];
    if (enabledMods.indexOf(mod) === -1) {
      return reply.code(400).send({ error: 'Module "' + mod + '" is not enabled for this organization' });
    }

    const loginPage = role === 'admin' ? 'admin-login' : 'supervisor-login';
    const qrData = `${APP_URL}/${org.slug}/${mod}/${loginPage}`;

    const svg = await QRCode.toString(qrData, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 512,
      color: { dark: '#1e293b', light: '#ffffff' }
    });

    reply.header('Content-Type', 'image/svg+xml');
    reply.header('Cache-Control', 'public, max-age=3600');
    return svg;
  });

  // === AI Assistant Config (per org) ===

  fastify.get('/superadmin/organizations/:id/ai-config', async (request, reply) => {
    const { id } = request.params;
    const org = await prisma.organization.findUnique({
      where: { id },
      select: {
        aiEnabled: true, aiProvider: true, aiModel: true, aiApiKey: true,
        aiMonthlyTokenLimit: true, aiTokensUsedThisMonth: true, aiTokensResetAt: true,
        aiDailyUserQueryLimit: true
      }
    });
    if (!org) return reply.code(404).send({ error: 'Organization not found' });

    const result = {
      aiEnabled: org.aiEnabled,
      aiProvider: org.aiProvider,
      aiModel: org.aiModel,
      hasApiKey: !!org.aiApiKey,
      aiMonthlyTokenLimit: org.aiMonthlyTokenLimit,
      aiTokensUsedThisMonth: org.aiTokensUsedThisMonth,
      aiTokensResetAt: org.aiTokensResetAt,
      aiDailyUserQueryLimit: org.aiDailyUserQueryLimit
    };

    // Return masked key hints so admin can see which key is configured
    if (org.aiApiKey) {
      try {
        const decrypted = decryptField(org.aiApiKey);
        if (decrypted) {
          if (org.aiProvider === 'azure-openai') {
            const parts = decrypted.split('|');
            if (parts.length === 2) {
              result.azureEndpoint = parts[0];
              result.maskedKey = parts[1].length > 8
                ? parts[1].slice(0, 4) + '••••••••' + parts[1].slice(-4)
                : '••••••••••••';
            }
          } else if (org.aiProvider === 'gemini') {
            result.maskedKey = decrypted.length > 8
              ? decrypted.slice(0, 4) + '••••••••' + decrypted.slice(-4)
              : '••••••••••••';
          }
        }
      } catch { /* ignore decryption errors */ }
    }

    return result;
  });

  fastify.patch('/superadmin/organizations/:id/ai-config', async (request, reply) => {
    const { id } = request.params;
    const schema = z.object({
      aiEnabled: z.boolean().optional(),
      aiProvider: z.enum(['azure-openai', 'gemini', 'vertex-ai']).nullable().optional(),
      aiModel: z.string().max(100).nullable().optional(),
      aiApiKey: z.string().max(4000).nullable().optional(),
      aiMonthlyTokenLimit: z.number().int().min(10000).max(10000000).optional(),
      aiDailyUserQueryLimit: z.number().int().min(10).max(1000).optional(),
      resetMonthlyTokens: z.boolean().optional()
    });

    const data = schema.parse(request.body);

    const existing = await prisma.organization.findUnique({ where: { id } });
    if (!existing || existing.status === 'DELETED') {
      return reply.code(404).send({ error: 'Organization not found' });
    }

    // Encrypt the API key if provided
    const updateData = {};
    if (data.aiEnabled !== undefined) updateData.aiEnabled = data.aiEnabled;
    if (data.aiProvider !== undefined) updateData.aiProvider = data.aiProvider;
    if (data.aiModel !== undefined) updateData.aiModel = data.aiModel;
    if (data.aiApiKey !== undefined) {
      updateData.aiApiKey = data.aiApiKey ? encryptField(data.aiApiKey) : null;
    }
    if (data.aiMonthlyTokenLimit !== undefined) updateData.aiMonthlyTokenLimit = data.aiMonthlyTokenLimit;
    if (data.aiDailyUserQueryLimit !== undefined) updateData.aiDailyUserQueryLimit = data.aiDailyUserQueryLimit;
    if (data.resetMonthlyTokens) { updateData.aiTokensUsedThisMonth = 0; updateData.aiTokensResetAt = new Date(); }

    const updated = await prisma.organization.update({
      where: { id },
      data: updateData,
      select: { aiEnabled: true, aiProvider: true, aiModel: true, aiApiKey: true }
    });

    await prisma.auditLog.create({
      data: {
        orgId: id,
        actorType: 'super_admin',
        actorId: request.user.id,
        action: 'ai_config_updated',
        entityType: 'Organization',
        entityId: id,
        newValue: { aiEnabled: updated.aiEnabled, aiProvider: updated.aiProvider, aiModel: updated.aiModel, hasApiKey: !!updated.aiApiKey }
      }
    });

    return {
      aiEnabled: updated.aiEnabled,
      aiProvider: updated.aiProvider,
      aiModel: updated.aiModel,
      hasApiKey: !!updated.aiApiKey
    };
  });

  // ── AI System Health Overview ──
  fastify.get('/superadmin/ai-health', async () => {
    const result = { infrastructure: {}, orgs: [], usage: {} };

    // Infrastructure checks
    result.infrastructure.vertexProject = process.env.VERTEX_AI_PROJECT || null;
    result.infrastructure.vertexRegion = process.env.VERTEX_AI_REGION || 'asia-south1';
    result.infrastructure.llmEnabled = !process.env.VERTEX_AI_ENABLED || process.env.VERTEX_AI_ENABLED === 'true' || process.env.VERTEX_AI_ENABLED === '1';
    result.infrastructure.slackConfigured = !!process.env.SLACK_WEBHOOK_URL;
    result.infrastructure.telegramConfigured = !!(process.env.ALERT_TELEGRAM_BOT_TOKEN && process.env.ALERT_TELEGRAM_CHAT_ID);
    result.infrastructure.encryptionConfigured = !!(process.env.DATA_ENCRYPTION_KEY && process.env.DATA_ENCRYPTION_KEY.length === 64);

    // Metadata server test
    try {
      const res = await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token', {
        headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3000)
      });
      result.infrastructure.metadataToken = res.ok ? 'ok' : `error_${res.status}`;
    } catch (e) {
      result.infrastructure.metadataToken = 'unreachable';
    }

    // Org AI configs
    const orgs = await prisma.organization.findMany({
      where: { status: 'ACTIVE' },
      select: {
        id: true, name: true, aiEnabled: true, aiProvider: true, aiModel: true,
        aiApiKey: true, aiMonthlyTokenLimit: true, aiTokensUsedThisMonth: true,
        aiDailyUserQueryLimit: true
      },
      orderBy: { name: 'asc' }
    });

    result.orgs = orgs.map(o => ({
      id: o.id, name: o.name, aiEnabled: o.aiEnabled,
      provider: o.aiProvider, model: o.aiModel,
      hasApiKey: !!o.aiApiKey,
      keyRequired: o.aiProvider && o.aiProvider !== 'vertex-ai',
      keyMissing: o.aiProvider && o.aiProvider !== 'vertex-ai' && !o.aiApiKey,
      tokensUsed: o.aiTokensUsedThisMonth, tokenLimit: o.aiMonthlyTokenLimit,
      dailyLimit: o.aiDailyUserQueryLimit
    }));

    // Global usage stats (last 24h and last 30d)
    const now = new Date();
    const day = new Date(now); day.setHours(0, 0, 0, 0);
    const month = new Date(now.getFullYear(), now.getMonth(), 1);

    const safe = (p, fb) => p.catch(() => fb);
    const [todayStats, monthStats] = await Promise.all([
      safe(prisma.aiUsageLog.aggregate({
        where: { createdAt: { gte: day } },
        _count: true,
        _sum: { totalTokens: true, estimatedCostUsd: true }
      }), { _count: 0, _sum: {} }),
      safe(prisma.aiUsageLog.aggregate({
        where: { createdAt: { gte: month } },
        _count: true,
        _sum: { totalTokens: true, estimatedCostUsd: true }
      }), { _count: 0, _sum: {} })
    ]);

    result.usage = {
      todayQueries: todayStats._count || 0,
      todayTokens: todayStats._sum?.totalTokens || 0,
      todayCostUsd: Math.round((todayStats._sum?.estimatedCostUsd || 0) * 10000) / 10000,
      monthQueries: monthStats._count || 0,
      monthTokens: monthStats._sum?.totalTokens || 0,
      monthCostUsd: Math.round((monthStats._sum?.estimatedCostUsd || 0) * 10000) / 10000
    };

    return result;
  });

  // ── Vertex AI Diagnostic (superadmin only — already protected by plugin-level hook) ──
  fastify.get('/superadmin/ai-diagnostic', async () => {
    const crypto = require('crypto');
    const results = { auth: {}, metadata: {}, vertex: {}, env: {} };

    // Check env vars
    results.env.VERTEX_AI_PROJECT = process.env.VERTEX_AI_PROJECT || '(not set)';
    results.env.VERTEX_AI_REGION = process.env.VERTEX_AI_REGION || 'asia-south1 (default)';
    results.env.VERTEX_AI_ENABLED = process.env.VERTEX_AI_ENABLED ?? 'true (default)';
    results.env.GOOGLE_APPLICATION_CREDENTIALS = process.env.GOOGLE_APPLICATION_CREDENTIALS || '(not set)';

    // Check if SA key file exists
    const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    let saKeyFileExists = false;
    if (credPath) {
      try {
        require('fs').accessSync(credPath);
        saKeyFileExists = true;
        results.env.saKeyFileExists = true;
      } catch (_) {
        results.env.saKeyFileExists = false;
        results.env.saKeyFileError = 'File not found at: ' + credPath;
      }
    }

    // === Method 1: Service Account Key file ===
    let saKeyToken = null;
    let saCreds = null;
    if (credPath && saKeyFileExists) {
      try { saCreds = JSON.parse(require('fs').readFileSync(credPath, 'utf8')); } catch (e) {
        results.auth.fileParseError = e.message;
      }
    }
    // Fallback: GOOGLE_SA_KEY env var (if someone set it directly)
    if (!saCreds) {
      const saKeyRaw = process.env.GOOGLE_SA_KEY;
      if (saKeyRaw) {
        try {
          saCreds = JSON.parse(saKeyRaw);
        } catch (_) {
          try { saCreds = JSON.parse(Buffer.from(saKeyRaw, 'base64').toString('utf8')); } catch (_2) {}
        }
      }
    }

    if (saCreds) {
      results.auth.saKeyFound = true;
      results.auth.clientEmail = saCreds.client_email;
      results.auth.projectId = saCreds.project_id;
      try {
        const now = Math.floor(Date.now() / 1000);
        const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
        const payload = Buffer.from(JSON.stringify({
          iss: saCreds.client_email, sub: saCreds.client_email,
          aud: 'https://oauth2.googleapis.com/token',
          scope: 'https://www.googleapis.com/auth/cloud-platform',
          iat: now, exp: now + 3600
        })).toString('base64url');
        const signature = crypto.createSign('RSA-SHA256').update(`${header}.${payload}`).sign(saCreds.private_key, 'base64url');
        const jwt = `${header}.${payload}.${signature}`;
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
          signal: AbortSignal.timeout(10000)
        });
        if (tokenRes.ok) {
          const tokenData = await tokenRes.json();
          results.auth.saTokenOk = true;
          results.auth.tokenExpiresIn = tokenData.expires_in + 's';
          saKeyToken = tokenData.access_token;
        } else {
          results.auth.saTokenOk = false;
          results.auth.saTokenError = (await tokenRes.text()).slice(0, 300);
        }
      } catch (e) {
        results.auth.saTokenOk = false;
        results.auth.saTokenError = e.message;
      }
    } else {
      results.auth.saKeyFound = false;
    }

    // === Method 2: GCE Metadata Server ===
    try {
      const res = await fetch('http://169.254.169.254/computeMetadata/v1/project/project-id', {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        results.metadata.projectId = (await res.text()).trim();
        results.metadata.reachable = true;
      } else {
        results.metadata.reachable = false;
        results.metadata.status = res.status;
      }
    } catch (e) {
      results.metadata.reachable = false;
      results.metadata.error = e.message.slice(0, 200);
    }

    if (results.metadata.reachable) {
      try {
        const res = await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token', {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(3000)
        });
        if (res.ok) {
          const data = await res.json();
          results.metadata.tokenAvailable = true;
          results.metadata.tokenExpiresIn = data.expires_in + 's';
          if (!saKeyToken) saKeyToken = data.access_token;
        } else {
          results.metadata.tokenAvailable = false;
        }
      } catch (e) {
        results.metadata.tokenAvailable = false;
      }
    }

    // === Test actual Vertex AI endpoint ===
    if (saKeyToken) {
      try {
        const project = process.env.VERTEX_AI_PROJECT || saCreds?.project_id || results.metadata.projectId;
        const region = process.env.VERTEX_AI_REGION || 'asia-south1';
        const testRes = await fetch(
          `https://${region}-aiplatform.googleapis.com/v1/projects/${project}/locations/${region}/publishers/google/models/gemini-2.5-flash`,
          { headers: { 'Authorization': `Bearer ${saKeyToken}` }, signal: AbortSignal.timeout(10000) }
        );
        results.vertex.status = testRes.status;
        results.vertex.ok = testRes.ok;
        if (!testRes.ok) {
          results.vertex.error = (await testRes.text()).slice(0, 500);
        } else {
          results.vertex.modelAccessible = true;
        }
      } catch (e) {
        results.vertex.error = e.message;
      }
    } else {
      results.vertex.skipped = 'No access token available from SA key or metadata server';
    }

    // === Summary ===
    if (results.metadata.reachable && results.metadata.tokenAvailable && results.vertex.ok) {
      results.summary = 'Vertex AI working via GCE metadata server (host networking). Everything is operational.';
    } else if (results.auth.saTokenOk && results.vertex.ok) {
      results.summary = 'Vertex AI working via Service Account Key (fallback). Everything is operational.';
    } else if (!results.metadata.reachable && !results.auth.saKeyFound) {
      results.summary = 'BROKEN: Metadata server unreachable and no SA key found. Ensure API container uses network_mode: host in docker-compose.yml.';
    } else if (results.metadata.reachable && !results.metadata.tokenAvailable) {
      results.summary = 'Metadata server reachable but token unavailable. Check VM service account has Vertex AI User role.';
    } else if (results.auth.saKeyFound && !results.auth.saTokenOk) {
      results.summary = 'SA key found but token exchange failed. Check private_key in GOOGLE_SA_KEY.';
    } else {
      results.summary = 'Vertex AI is not working. Check auth section and vertex section for details.';
    }

    return results;
  });

  // ═══════════════════════════════════════════════════════════
  //  TENANT DATA RESET — Preview + Execute
  // ═══════════════════════════════════════════════════════════

  // Preview: show counts of what will be deleted
  fastify.get('/superadmin/organizations/:id/reset-preview', async (request, reply) => {
    const { id } = request.params;
    const org = await prisma.organization.findUnique({
      where: { id },
      select: { id: true, name: true, slug: true, status: true, dataResetInProgress: true, dataResetStartedAt: true }
    });
    if (!org || org.status === 'DELETED') {
      return reply.code(404).send({ error: 'Organization not found' });
    }

    const [cleaningRecords, cleaningImages, tickets, attendance, dutyRosters, notifications, auditLogs, aiUsageLogs] = await Promise.all([
      prisma.cleaningRecord.count({ where: { orgId: id } }),
      prisma.cleaningImage.count({ where: { cleaningRecord: { orgId: id } } }),
      prisma.ticket.count({ where: { orgId: id } }),
      prisma.attendance.count({ where: { orgId: id } }),
      prisma.dutyRoster.count({ where: { orgId: id } }),
      prisma.notification.count({ where: { orgId: id } }),
      prisma.auditLog.count({ where: { orgId: id } }),
      prisma.aiUsageLog.count({ where: { orgId: id } }),
    ]);

    return {
      org: { id: org.id, name: org.name, slug: org.slug, status: org.status },
      counts: { cleaningRecords, cleaningImages, tickets, attendance, dutyRosters, notifications, auditLogs, aiUsageLogs },
      estimatedR2Files: cleaningImages,
      dataResetInProgress: org.dataResetInProgress,
      dataResetStartedAt: org.dataResetStartedAt,
    };
  });

  // Execute: delete all operational data, keep config
  const RESET_STALE_MINUTES = 10;
  fastify.post('/superadmin/organizations/:id/reset-data', {
    config: {
      rateLimit: { max: 1, timeWindow: 300000, keyGenerator: (req) => req.ip }
    }
  }, async (request, reply) => {
    const { id } = request.params;
    const { confirmSlug, reason } = request.body || {};

    // ── Validation ──
    if (!confirmSlug || typeof confirmSlug !== 'string') {
      return reply.code(400).send({ error: 'confirmSlug is required' });
    }
    if (!reason || typeof reason !== 'string' || reason.trim().length < 3) {
      return reply.code(400).send({ error: 'reason is required (min 3 characters)' });
    }

    const org = await prisma.organization.findUnique({
      where: { id },
      select: { id: true, name: true, slug: true, status: true, dataResetInProgress: true, dataResetStartedAt: true }
    });
    if (!org) {
      return reply.code(404).send({ error: 'Organization not found' });
    }
    if (org.status !== 'ACTIVE') {
      return reply.code(400).send({ error: 'Only ACTIVE organizations can be reset' });
    }
    if (confirmSlug.trim().toLowerCase() !== org.slug.toLowerCase()) {
      return reply.code(400).send({ error: 'Slug does not match. Please type the exact organization slug to confirm.' });
    }

    // Stale lock detection: allow re-run if previous reset stalled > 10 min
    if (org.dataResetInProgress) {
      const elapsed = org.dataResetStartedAt ? (Date.now() - new Date(org.dataResetStartedAt).getTime()) / 60000 : Infinity;
      if (elapsed < RESET_STALE_MINUTES) {
        return reply.code(409).send({ error: 'Data reset already in progress. Please wait and try again.', startedAt: org.dataResetStartedAt });
      }
      fastify.log.warn(`[data-reset] Stale lock detected for org ${org.slug} (started ${org.dataResetStartedAt}). Re-running reset.`);
    }

    // ── Step 1: Lock ──
    await prisma.organization.update({
      where: { id },
      data: { dataResetInProgress: true, dataResetStartedAt: new Date() }
    });

    const deleted = {};
    try {
      // ── Step 2: Invalidate all tokens (force logout) ──
      const tokenCutoff = new Date();
      await prisma.user.updateMany({
        where: { orgId: id },
        data: { tokenInvalidBefore: tokenCutoff }
      });

      // ── Steps 3-10: Delete operational data ──
      // 3. AI usage logs
      const r3 = await prisma.aiUsageLog.deleteMany({ where: { orgId: id } });
      deleted.aiUsageLogs = r3.count;

      // 4. Notifications
      const r4 = await prisma.notification.deleteMany({ where: { orgId: id } });
      deleted.notifications = r4.count;

      // 5-6. Duty rosters (DutyRosterWorker cascades from DutyRoster)
      const r6 = await prisma.dutyRoster.deleteMany({ where: { orgId: id } });
      deleted.dutyRosters = r6.count;
      const r6b = await prisma.floorCheckIn.deleteMany({ where: { orgId: id } });
      deleted.floorCheckIns = r6b.count;
      const r6c = await prisma.roomVacancy.deleteMany({ where: { orgId: id } });
      deleted.roomVacancies = r6c.count;
      // Offs noted in advance go with the attendance they belong to.
      const r6d = await prisma.plannedOff.deleteMany({ where: { orgId: id } });
      deleted.plannedOffs = r6d.count;

      // 7. Attendance
      const r7 = await prisma.attendance.deleteMany({ where: { orgId: id } });
      deleted.attendance = r7.count;

      // 8. Cleaning records (CleaningImage + _CleaningRecordToWorker cascade)
      const r8 = await prisma.cleaningRecord.deleteMany({ where: { orgId: id } });
      deleted.cleaningRecords = r8.count;

      // 9. Tickets (_TicketResolvedWorkers cascades)
      const r9 = await prisma.ticket.deleteMany({ where: { orgId: id } });
      deleted.tickets = r9.count;

      // 10. Audit logs (delete existing, we'll create the reset entry after)
      const r10 = await prisma.auditLog.deleteMany({ where: { orgId: id } });
      deleted.auditLogs = r10.count;

      // ── Step 11: Reset counters ──
      await prisma.organization.update({
        where: { id },
        data: { aiTokensUsedThisMonth: 0, aiTokensResetAt: new Date() }
      });

      // ── Step 12: Audit log the reset itself ──
      await prisma.auditLog.create({
        data: {
          orgId: id,
          actorType: 'super_admin',
          actorId: request.user.id,
          action: 'org_data_reset',
          entityType: 'Organization',
          entityId: id,
          newValue: { reason: reason.trim(), deleted },
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'] || null,
          deviceType: /mobile|android|iphone/i.test(request.headers['user-agent'] || '') ? 'mobile' : 'desktop',
        }
      });

    } catch (err) {
      // Unlock: a hospital left locked shuts its users out (503) and refuses a new run for 10 minutes.
      // Every step is safe to run again; the route's limit allows the next run from this address after 5 minutes.
      fastify.log.error(`[data-reset] Failed for org ${org.slug}: ${err.message}`);
      await prisma.organization.update({ where: { id }, data: { dataResetInProgress: false, dataResetStartedAt: null } });
      return reply.code(500).send({ error: 'Data reset failed part way. The hospital is unlocked. Wait 5 minutes, then run the reset again to finish it.', details: err.message });
    }

    // ── Step 13: Unlock ──
    await prisma.organization.update({
      where: { id },
      data: { dataResetInProgress: false, dataResetStartedAt: null }
    });

    // ── Step 14: Async R2 cleanup (fire-and-forget) ──
    bulkDeleteByPrefix(id).catch(err => {
      fastify.log.error(`[data-reset] R2 cleanup failed for org ${id}: ${err.message}`);
    });

    fastify.log.info(`[data-reset] Completed for org ${org.slug} by user ${request.user.id}. Deleted: ${JSON.stringify(deleted)}`);

    return { reset: true, orgId: id, orgSlug: org.slug, deleted, r2Cleanup: 'queued' };
  });
}

module.exports = superadminRoutes;
module.exports.RESERVED_SLUGS = RESERVED_SLUGS;

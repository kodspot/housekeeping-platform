'use strict';

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const QRCode = require('qrcode');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { BCRYPT_COST, passwordSchema } = require('../lib/security');
const { strictRateLimit, loginRateLimit } = require('../middleware/rateLimits');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { APP_URL } = require('../config/env');
const { photoTokenFields } = require('../lib/photo-token');
const { keepsClockTimes } = require('../services/settings');

// ── Audit helpers ──
function getClientIp(request) {
  // Caddy sets X-Forwarded-For; use first (client) IP
  const xff = request.headers['x-forwarded-for'];
  if (xff) return xff.split(',')[0].trim();
  return request.ip || null;
}

function parseDeviceType(ua) {
  if (!ua) return 'unknown';
  ua = ua.toLowerCase();
  if (/tablet|ipad|playbook|silk|(android(?!.*mobi))/i.test(ua)) return 'tablet';
  if (/mobile|iphone|ipod|android.*mobi|blackberry|opera mini|iemobile|wpdesktop/i.test(ua)) return 'mobile';
  return 'desktop';
}

function auditContext(request) {
  const ua = request.headers['user-agent'] || null;
  return {
    ipAddress: getClientIp(request),
    userAgent: ua,
    deviceType: parseDeviceType(ua)
  };
}

// Constant-time comparison that doesn't leak input length
function safeCompareKeys(input, secret) {
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(input), hash(secret));
}

async function authRoutes(fastify, opts) {

  // Bootstrap: Create first SUPER_ADMIN (one-time, protected by ADMIN_KEY)
  fastify.post('/auth/bootstrap', {
    config: { rateLimit: strictRateLimit }
  }, async (request, reply) => {
    const schema = z.object({
      adminKey: z.string().min(1),
      name: z.string().min(1).max(100).trim(),
      email: z.string().email().max(200),
      password: passwordSchema
    });

    const { adminKey, name, email, password } = schema.parse(request.body);

    if (!process.env.ADMIN_KEY || !safeCompareKeys(adminKey, process.env.ADMIN_KEY)) {
      await new Promise(r => setTimeout(r, 500 + Math.random() * 500));
      return reply.code(403).send({ error: 'Invalid admin key' });
    }

    // Only allow if no SUPER_ADMIN exists yet
    const existing = await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
    if (existing) {
      return reply.code(409).send({ error: 'SuperAdmin already exists. Use /auth/login instead.' });
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);

    const user = await prisma.user.create({
      data: {
        name,
        email: email.toLowerCase().trim(),
        passwordHash,
        role: 'SUPER_ADMIN',
        orgId: null
      }
    });

    const token = jwt.sign(
      { userId: user.id, orgId: null, role: 'SUPER_ADMIN' },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    return { token, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
  });

  // Login: email + password → JWT (also supports ADMIN_KEY-only for SuperAdmin)
  fastify.post('/auth/login', {
    config: { rateLimit: loginRateLimit }
  }, async (request, reply) => {
    const schema = z.object({
      email: z.string().email().max(200).optional(),
      password: z.string().min(1).max(100).optional(),
      orgId: z.string().uuid().optional(),
      orgSlug: z.string().max(50).optional(),
      adminKey: z.string().min(1).optional()
    });

    const { email, password, orgId, orgSlug, adminKey } = schema.parse(request.body);

    // ADMIN_KEY-only login for SuperAdmin
    if (adminKey) {
      if (!process.env.ADMIN_KEY || !safeCompareKeys(adminKey, process.env.ADMIN_KEY)) {
        await new Promise(r => setTimeout(r, 500 + Math.random() * 500));
        return reply.code(401).send({ error: 'Invalid admin key' });
      }
      const superAdmin = await prisma.user.findFirst({
        where: { role: 'SUPER_ADMIN', isActive: true },
        select: { id: true, orgId: true, role: true, name: true, email: true }
      });
      if (!superAdmin) return reply.code(404).send({ error: 'No SuperAdmin account exists. Use /auth/bootstrap first.' });

      const token = jwt.sign(
        { userId: superAdmin.id, orgId: null, role: 'SUPER_ADMIN' },
        process.env.JWT_SECRET,
        { expiresIn: '24h' }
      );
      // Audit: super admin login (fire-and-forget)
      prisma.auditLog.create({ data: {
        orgId: null, actorType: 'super_admin', actorId: superAdmin.id,
        action: 'login', entityType: 'User', entityId: superAdmin.id,
        newValue: { name: superAdmin.name, email: superAdmin.email, role: 'SUPER_ADMIN', method: 'admin_key' },
        ...auditContext(request)
      } }).catch(() => {});
      // Create LoginSession (fire-and-forget)
      const _ac1 = auditContext(request);
      prisma.loginSession.create({ data: {
        orgId: null, userId: superAdmin.id,
        loginAt: new Date(), lastSeenAt: new Date(),
        ipAddress: _ac1.ipAddress, userAgent: _ac1.userAgent, device: _ac1.deviceType
      } }).catch(() => {});
      return { token, ...photoTokenFields(superAdmin.id, null, jwt.decode(token).exp, jwt.decode(token).iat), user: { id: superAdmin.id, name: superAdmin.name, email: superAdmin.email, role: superAdmin.role, orgId: null } };
    }

    // Normal email+password login
    if (!email || !password) return reply.code(400).send({ error: 'Email and password are required' });
    const normalizedEmail = email.toLowerCase().trim();

    const users = await prisma.user.findMany({
      where: { email: normalizedEmail, isActive: true },
      select: { id: true, orgId: true, role: true, name: true, email: true, passwordHash: true, mustChangePassword: true }
    });

    if (users.length === 0) {
      // Audit: failed login - unknown email (fire-and-forget, no actorId since user unknown)
      prisma.auditLog.create({ data: {
        orgId: null, actorType: 'unknown', actorId: null,
        action: 'login_failed', entityType: 'User', entityId: null,
        newValue: { email: normalizedEmail, reason: 'unknown_email' },
        ...auditContext(request)
      } }).catch(() => {});
      await new Promise(r => setTimeout(r, 500 + Math.random() * 500));
      return reply.code(401).send({ error: 'Invalid credentials' });
    }

    // Single match or caller specified orgId/orgSlug
    let user;
    if (users.length === 1) {
      user = users[0];
    } else {
      // Resolve orgSlug to orgId if provided
      let resolvedOrgId = orgId;
      if (!resolvedOrgId && orgSlug) {
        const org = await prisma.organization.findUnique({ where: { slug: orgSlug }, select: { id: true } });
        if (org) resolvedOrgId = org.id;
      }
      if (!resolvedOrgId) {
        // Which hospitals an e-mail has accounts in is told only after a correct password (bug S7).
        const matching = [];
        for (const u of users) if (await bcrypt.compare(password, u.passwordHash)) matching.push(u);
        if (!matching.length) {
          await new Promise(r => setTimeout(r, 500 + Math.random() * 500));
          return reply.code(401).send({ error: 'Invalid credentials' });
        }
        return reply.code(400).send({
          error: 'Multiple accounts found. Please specify organization.',
          organizations: matching.map(u => ({ orgId: u.orgId, role: u.role }))
        });
      }
      user = users.find(u => u.orgId === resolvedOrgId);
      if (!user) {
        await new Promise(r => setTimeout(r, 500 + Math.random() * 500));
        return reply.code(401).send({ error: 'Invalid credentials' });
      }
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      // Audit: failed login - wrong password
      prisma.auditLog.create({ data: {
        orgId: user.orgId, actorType: user.role.toLowerCase(), actorId: user.id,
        action: 'login_failed', entityType: 'User', entityId: user.id,
        newValue: { name: user.name, email: user.email, role: user.role, reason: 'wrong_password' },
        ...auditContext(request)
      } }).catch(() => {});
      await new Promise(r => setTimeout(r, 500 + Math.random() * 500));
      return reply.code(401).send({ error: 'Invalid credentials' });
    }

    // Check org status for non-superadmin
    let orgSlugValue = null;
    let orgNameValue = null;
    let orgLogoValue = null;
    if (user.orgId) {
      const org = await prisma.organization.findUnique({
        where: { id: user.orgId },
        select: { status: true, slug: true, name: true, logoUrl: true }
      });
      if (!org || org.status !== 'ACTIVE') {
        return reply.code(403).send({ error: 'Organization is not active' });
      }
      orgSlugValue = org.slug;
      orgNameValue = org.name;
      orgLogoValue = org.logoUrl || null;
    }

    const token = jwt.sign(
      { userId: user.id, orgId: user.orgId, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    // Audit: successful login (fire-and-forget)
    prisma.auditLog.create({ data: {
      orgId: user.orgId, actorType: user.role.toLowerCase(), actorId: user.id,
      action: 'login', entityType: 'User', entityId: user.id,
      newValue: { name: user.name, email: user.email, role: user.role, orgName: orgNameValue || null },
      ...auditContext(request)
    } }).catch(() => {});
    // Create LoginSession (fire-and-forget)
    const _ac2 = auditContext(request);
    prisma.loginSession.create({ data: {
      orgId: user.orgId, userId: user.id,
      loginAt: new Date(), lastSeenAt: new Date(),
      ipAddress: _ac2.ipAddress, userAgent: _ac2.userAgent, device: _ac2.deviceType
    } }).catch(() => {});

    return {
      token,
      ...photoTokenFields(user.id, user.orgId, jwt.decode(token).exp, jwt.decode(token).iat),
      user: { id: user.id, name: user.name, email: user.email, role: user.role, orgId: user.orgId, orgSlug: orgSlugValue, orgName: orgNameValue, orgLogoUrl: orgLogoValue, mustChangePassword: user.mustChangePassword }
    };
  });

  // Get current user profile
  const ME_ORG_FIELDS = { id: true, name: true, type: true, slug: true, logoUrl: true, enabledModules: true, attendanceMode: true, weeklyOffDays: true, presentThreshold: true, halfDayThreshold: true, nabhEnabled: true };
  fastify.get('/auth/me', {
    preHandler: [authenticateJWT]
  }, async (request, reply) => {
    const user = await prisma.user.findUnique({
      where: { id: request.user.id },
      select: {
        id: true, name: true, email: true, phone: true, role: true, orgId: true,
        isActive: true, createdAt: true, mustChangePassword: true,
        org: { select: ME_ORG_FIELDS }
      }
    });
    if (!user) return reply.code(404).send({ error: 'User not found' });
    // The super admin inside a hospital (X-Org-Id, middleware/auth.js) gets that hospital, as its
    // admin does: pages read its attendance mode, modules and logo from here (review 28 Dec 2026).
    if (user.role === 'SUPER_ADMIN' && request.user.orgId) {
      user.org = await prisma.organization.findUnique({ where: { id: request.user.orgId }, select: ME_ORG_FIELDS });
    }
    if (user.org) user.org.clockTimes = await keepsClockTimes(user.org.id);
    return { ...user, ...photoTokenFields(request.user.id, request.user.orgId, request.signInExp, request.signInIat) };
  });

  // Change own password
  fastify.patch('/auth/password', {
    preHandler: [authenticateJWT]
  }, async (request, reply) => {
    const schema = z.object({
      currentPassword: z.string().min(1),
      newPassword: passwordSchema
    });

    const { currentPassword, newPassword } = schema.parse(request.body);

    const user = await prisma.user.findUnique({
      where: { id: request.user.id },
      select: { passwordHash: true }
    });

    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) {
      return reply.code(400).send({ error: 'Current password is incorrect' });
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);
    await prisma.user.update({
      where: { id: request.user.id },
      data: { passwordHash, tokenInvalidBefore: new Date(), mustChangePassword: false }
    });

    // Audit: password changed
    prisma.auditLog.create({ data: {
      orgId: request.user.orgId, actorType: request.user.role.toLowerCase(), actorId: request.user.id,
      action: 'password_changed', entityType: 'User', entityId: request.user.id,
      newValue: { note: 'Password changed by user' },
      ...auditContext(request)
    } }).catch(() => {});

    // Issue a fresh token so the current session stays alive
    const newToken = jwt.sign(
      { userId: request.user.id, orgId: request.user.orgId, role: request.user.role },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    return { success: true, message: 'Password updated', token: newToken };
  });

  // Logout: audit the logout event before client clears token
  fastify.post('/auth/logout', {
    preHandler: [authenticateJWT]
  }, async (request, reply) => {
    const user = await prisma.user.findUnique({
      where: { id: request.user.id },
      select: { id: true, name: true, email: true, role: true, orgId: true }
    });
    if (user) {
      // The super admin's sign-out is completed on the server (owner's decision 29 Dec 2026).
      // Measured from the sign-in's own start, not from now: a sign-out that arrives late on a
      // slow network never ends a sign-in made after it. Older sign-ins of the account end too;
      // newer ones (another device) stay. Never moved back. Hospital accounts: BUGS.md Q17 (a
      // login shared by several people must not sign colleagues out; the owner decides).
      const endsUpTo = new Date((request.signInIat + 1) * 1000);
      if (user.role === 'SUPER_ADMIN' && request.signInIat && (!request.user.tokenInvalidBefore || request.user.tokenInvalidBefore < endsUpTo)) {
        await prisma.user.update({ where: { id: user.id }, data: { tokenInvalidBefore: endsUpTo } });
      }
      await prisma.auditLog.create({ data: {
        orgId: user.orgId, actorType: user.role.toLowerCase(), actorId: user.id,
        action: 'logout', entityType: 'User', entityId: user.id,
        newValue: { name: user.name, email: user.email, role: user.role },
        ...auditContext(request)
      } });
      // Close the most recent open LoginSession for this user
      const openSession = await prisma.loginSession.findFirst({
        where: { userId: user.id, logoutAt: null },
        orderBy: { loginAt: 'desc' }
      });
      if (openSession) {
        const duration = Math.round((Date.now() - openSession.loginAt.getTime()) / 60000);
        await prisma.loginSession.update({
          where: { id: openSession.id },
          data: { logoutAt: new Date(), logoutType: 'manual', duration }
        }).catch(() => {});
      }
    }
    return { success: true };
  });

  // DPDP Act Sec 6 — Data portability: export all personal data for the current user
  fastify.get('/auth/export', {
    preHandler: [authenticateJWT],
    config: { rateLimit: strictRateLimit }
  }, async (request, reply) => {
    const userId = request.user.id;
    const orgId = request.user.orgId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true, name: true, email: true, phone: true, role: true,
        designation: true, employeeId: true, department: true, gender: true,
        dateOfBirth: true, dateOfJoin: true, address: true, notes: true,
        isActive: true, createdAt: true, updatedAt: true,
        org: { select: { name: true, type: true } }
      }
    });

    const cleaningRecords = orgId ? await prisma.cleaningRecord.findMany({
      where: { supervisorId: userId },
      select: { id: true, shift: true, notes: true, status: true, cleanedAt: true, createdAt: true,
        location: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500
    }) : [];

    const tickets = orgId ? await prisma.ticket.findMany({
      where: { OR: [{ createdById: userId }, { assignedToId: userId }] },
      select: { id: true, title: true, description: true, status: true, priority: true, source: true,
        createdAt: true, resolvedAt: true, location: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500
    }) : [];

    const auditLogs = orgId ? await prisma.auditLog.findMany({
      where: { actorId: userId },
      select: { id: true, action: true, entityType: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 500
    }) : [];

    reply.header('content-disposition', 'attachment; filename="kodspot-data-export.json"');
    return {
      exportedAt: new Date().toISOString(),
      platform: 'Kodspot Housekeeping',
      user,
      cleaningRecords,
      tickets,
      auditLogs
    };
  });

  // === Login QR Code Generator (for admin panel) ===
  const VALID_MODULES_QR = ['hk', 'ele', 'civil', 'asset', 'complaints', 'nursing'];
  const VALID_ROLES_QR = ['admin', 'supervisor'];

  fastify.get('/auth/login-qr', {
    preHandler: [authenticateJWT, requireRole('ADMIN')]
  }, async (request, reply) => {
    const { mod, role } = request.query;

    if (!mod || VALID_MODULES_QR.indexOf(mod) === -1) {
      return reply.code(400).send({ error: 'Invalid module' });
    }
    if (!role || VALID_ROLES_QR.indexOf(role) === -1) {
      return reply.code(400).send({ error: 'Invalid role' });
    }

    const org = await prisma.organization.findUnique({
      where: { id: request.user.orgId },
      select: { slug: true, enabledModules: true }
    });
    if (!org || !org.slug) return reply.code(400).send({ error: 'Organization not configured' });

    const enabledMods = org.enabledModules || ['hk'];
    if (enabledMods.indexOf(mod) === -1) {
      return reply.code(400).send({ error: 'Module not enabled' });
    }

    const loginPage = role === 'admin' ? 'admin-login' : 'supervisor-login';
    const qrData = `${APP_URL}/${org.slug}/${mod}/${loginPage}`;

    const svg = await QRCode.toString(qrData, {
      type: 'svg',
      errorCorrectionLevel: 'H',
      margin: 2,
      width: 1024,
      color: { dark: '#1e293b', light: '#ffffff' }
    });

    reply.header('Content-Type', 'image/svg+xml');
    reply.header('Cache-Control', 'public, max-age=3600');
    return svg;
  });

  // ── Admin: view login sessions ──
  fastify.get('/auth/login-sessions', {
    preHandler: [authenticateJWT, requireRole('ADMIN')]
  }, async (request, reply) => {
    const orgId = request.user.orgId;

    const schema = z.object({
      userId: z.string().uuid().optional(),
      limit: z.string().regex(/^\d+$/).optional(),
      offset: z.string().regex(/^\d+$/).optional()
    });

    const query = schema.parse(request.query);
    const where = { orgId };
    if (query.userId) where.userId = query.userId;

    const [sessions, total] = await Promise.all([
      prisma.loginSession.findMany({
        where,
        include: { user: { select: { id: true, name: true, email: true, role: true } } },
        orderBy: { loginAt: 'desc' },
        take: Math.min(parseInt(query.limit || '50'), 200),
        skip: parseInt(query.offset || '0')
      }),
      prisma.loginSession.count({ where })
    ]);

    return { sessions, total };
  });
}

module.exports = authRoutes;
module.exports.safeCompareKeys = safeCompareKeys; // the owner confirms settings with the admin key (routes/settings.js)

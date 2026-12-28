'use strict';

// Hospital settings: read, change (password asked again), history. Only the hospital's
// admins and the super admin (with a hospital chosen, X-Org-Id) get here; supervisors are
// refused. The list of settings and their defaults: services/settings.js.

const { z } = require('zod');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { prisma } = require('../lib/prisma');
const { safeCompareKeys } = require('./auth');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { auditCtx, audit, auditInTransaction } = require('../lib/audit');
const { confirmSecret, confirmed, CONFIRM_REQUIRED } = require('../lib/settings-confirm');
const { SETTINGS, isValid, describeSettings, changeSetting, settingHistory } = require('../services/settings');

const CONFIRM_MINUTES = 15; // as GitHub "sudo mode": one password check covers a short burst of changes

// Hospital details its admins keep up to date themselves (owner 2026-12-28), with the limits of
// the super admin's hospital form. They are Organization columns (read by the NABH report, QR
// cards and pages), not OrgSetting rows. The name, web address (slug), type, modules and
// attendance rules stay with the owner. The logo: POST /locations/org-logo.
const HOSPITAL_DETAILS = { name: true, logoUrl: true, phone: true, email: true, address: true };
const detailsSchema = z.object({
  phone: z.string().max(20).optional(),
  email: z.string().email().max(200).optional().or(z.literal('')),
  address: z.string().max(500).optional()
}).strict();

// 5 password checks per 15 minutes per address and account (wrong-password guessing).
const confirmRateLimit = {
  max: 5,
  timeWindow: 15 * 60 * 1000,
  hook: 'preHandler',
  keyGenerator: (req) => `${req.ip}|${(req.user && req.user.id) || 'anon'}`
};

async function settingsRoutes(fastify) {
  const guard = [authenticateJWT, requireRole('ADMIN')];

  // The super admin must pick a hospital first (X-Org-Id); hospital admins always have one.
  function orgOf(request, reply) {
    if (!request.user.orgId) { reply.code(400).send({ error: 'Choose a hospital first' }); return null; }
    return request.user.orgId;
  }

  fastify.post('/settings/confirm-password', { preHandler: guard, config: { rateLimit: confirmRateLimit } }, async (request, reply) => {
    const { password } = z.object({ password: z.string().min(1).max(200) }).parse(request.body);
    const user = await prisma.user.findUnique({ where: { id: request.user.id }, select: { passwordHash: true } });
    // The owner (super admin) signs in with the admin key only, so the key confirms too (constant-time,
    // as at sign-in); a password set at first set-up still works. Hospital admins: their own password.
    const ownerKey = request.user.role === 'SUPER_ADMIN' && !!process.env.ADMIN_KEY && safeCompareKeys(password, process.env.ADMIN_KEY);
    const ok = ownerKey || (!!(user && user.passwordHash) && await bcrypt.compare(password, user.passwordHash));
    if (!ok) {
      audit({ ...auditCtx(request), action: 'settings_password_check_failed', entityType: 'User', entityId: request.user.id });
      // 400, not 401: the pages treat 401 as "signed out" and would log the admin out.
      return reply.code(400).send({ error: 'Password is incorrect', code: 'WRONG_PASSWORD' });
    }
    const confirmToken = jwt.sign({ userId: request.user.id, purpose: 'settings' }, confirmSecret(), { expiresIn: CONFIRM_MINUTES * 60 });
    return { confirmToken, expiresInSec: CONFIRM_MINUTES * 60 };
  });

  fastify.get('/settings', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const [described, hospital] = await Promise.all([
      describeSettings(orgId),
      prisma.organization.findUnique({ where: { id: orgId }, select: HOSPITAL_DETAILS })
    ]);
    return { ...described, hospital };
  });

  fastify.patch('/settings/hospital-details', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    if (!(await confirmed(request))) return reply.code(403).send(CONFIRM_REQUIRED);
    const data = detailsSchema.parse(request.body || {});
    if (data.email === '') data.email = null;
    const before = await prisma.organization.findUnique({ where: { id: orgId }, select: HOSPITAL_DETAILS });
    const changed = Object.keys(data).filter((k) => (data[k] || null) !== (before[k] || null));
    if (!changed.length) return before;
    const oldValue = Object.fromEntries(changed.map((k) => [k, before[k]]));
    const newValue = Object.fromEntries(changed.map((k) => [k, data[k]]));
    const ctx = auditCtx(request);
    return prisma.$transaction(async (tx) => {
      const updated = await tx.organization.update({ where: { id: orgId }, data: newValue, select: HOSPITAL_DETAILS });
      await auditInTransaction(tx, { ...ctx, orgId, action: 'hospital_details_changed', entityType: 'Organization', entityId: orgId, oldValue, newValue });
      return updated;
    });
  });

  fastify.put('/settings/:key', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const { key } = request.params;
    const def = Object.prototype.hasOwnProperty.call(SETTINGS, key) ? SETTINGS[key] : null;
    if (!def) return reply.code(404).send({ error: 'No such setting' });
    if (!(await confirmed(request))) return reply.code(403).send(CONFIRM_REQUIRED);
    const body = request.body || {};
    if (!('value' in body) || !isValid(def, body.value)) return reply.code(400).send({ error: 'Not an allowed value for this setting' });
    const ctx = auditCtx(request);
    return changeSetting({ orgId, key, value: body.value, actor: request.user, ctx });
  });

  fastify.get('/settings/:key/history', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const { key } = request.params;
    if (!Object.prototype.hasOwnProperty.call(SETTINGS, key)) return reply.code(404).send({ error: 'No such setting' });
    return { history: await settingHistory(orgId, key) };
  });
}

module.exports = settingsRoutes;

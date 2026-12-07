'use strict';

// Hospital settings: read, change (password asked again), history. Only the hospital's
// admins and the super admin (with a hospital chosen, X-Org-Id) get here; supervisors are
// refused. The list of settings and their defaults: services/settings.js.

const { z } = require('zod');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { prisma } = require('../lib/prisma');
const { authenticateJWT, requireRole } = require('../middleware/auth');
const { auditCtx, audit } = require('../lib/audit');
const { SETTINGS, isValid, describeSettings, changeSetting, settingHistory } = require('../services/settings');

const CONFIRM_MINUTES = 15; // as GitHub "sudo mode": one password check covers a short burst of changes
// Its own signing key, so a password pass can never be used to sign in (and a sign-in token
// can never pass as a password check).
const confirmSecret = () => process.env.JWT_SECRET + ':settings-confirm';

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

  // A valid password pass for this user, issued after their last password change.
  async function confirmed(request) {
    const token = request.headers['x-confirm-token'];
    if (!token) return false;
    let claims;
    try { claims = jwt.verify(token, confirmSecret()); } catch { return false; } // expired or not ours
    if (claims.purpose !== 'settings' || claims.userId !== request.user.id) return false;
    const user = await prisma.user.findUnique({ where: { id: request.user.id }, select: { tokenInvalidBefore: true } });
    if (user && user.tokenInvalidBefore && claims.iat * 1000 < user.tokenInvalidBefore.getTime()) return false;
    return true;
  }

  fastify.post('/settings/confirm-password', { preHandler: guard, config: { rateLimit: confirmRateLimit } }, async (request, reply) => {
    const { password } = z.object({ password: z.string().min(1).max(200) }).parse(request.body);
    const user = await prisma.user.findUnique({ where: { id: request.user.id }, select: { passwordHash: true } });
    const ok = !!(user && user.passwordHash) && await bcrypt.compare(password, user.passwordHash);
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
    return describeSettings(orgId);
  });

  fastify.put('/settings/:key', { preHandler: guard }, async (request, reply) => {
    const orgId = orgOf(request, reply);
    if (!orgId) return;
    const { key } = request.params;
    const def = Object.prototype.hasOwnProperty.call(SETTINGS, key) ? SETTINGS[key] : null;
    if (!def) return reply.code(404).send({ error: 'No such setting' });
    if (!(await confirmed(request))) {
      return reply.code(403).send({ error: 'Enter your password to change settings', code: 'CONFIRM_REQUIRED' });
    }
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

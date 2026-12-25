'use strict';

const { prisma } = require('./prisma');
const { safeErrorMessage, safeStackFrames } = require('./redact');

/**
 * Fire-and-forget audit log helper.
 * Logs both successes and failures without blocking the request.
 *
 * @param {object} opts
 * @param {string} opts.orgId
 * @param {string} opts.actorType   - 'admin' | 'supervisor' | 'super_admin' | 'worker' | 'system' | 'public'
 * @param {string} opts.actorId
 * @param {string} opts.action      - snake_case action name
 * @param {string} [opts.entityType]
 * @param {string} [opts.entityId]
 * @param {object} [opts.oldValue]
 * @param {object} [opts.newValue]
 * @param {string} [opts.ipAddress]
 * @param {string} [opts.userAgent]
 * @param {string} [opts.deviceType]
 * @param {string} [opts.sessionId]
 */
function audit(opts) {
  prisma.auditLog.create({
    data: {
      orgId: opts.orgId || null,
      actorType: opts.actorType || 'system',
      actorId: opts.actorId || null,
      action: opts.action,
      entityType: opts.entityType || null,
      entityId: opts.entityId || null,
      oldValue: opts.oldValue || null,
      newValue: opts.newValue || null,
      ipAddress: opts.ipAddress || null,
      userAgent: opts.userAgent || null,
      deviceType: opts.deviceType || null,
      sessionId: opts.sessionId || null
    }
  }).catch(err => { console.error('[audit] write failed:', { reason: safeErrorMessage(err), stack: safeStackFrames(err) }); });
}

/**
 * Build common audit fields from a Fastify request.
 */
function auditCtx(request) {
  const user = request.user || {};
  return {
    orgId: user.orgId || null,
    actorType: (user.role || 'unknown').toLowerCase().replace('super_admin', 'super_admin'),
    actorId: user.id || null,
    ipAddress: request.ip || null,
    userAgent: request.headers?.['user-agent'] || null
  };
}

/**
 * Same row as audit(), written inside the caller's transaction, for history that must never
 * be missing a change (e.g. hospital settings, whose restore reads it). Fails with the transaction.
 */
function auditInTransaction(tx, opts) {
  return tx.auditLog.create({
    data: {
      orgId: opts.orgId || null,
      actorType: opts.actorType || 'system',
      actorId: opts.actorId || null,
      action: opts.action,
      entityType: opts.entityType || null,
      entityId: opts.entityId || null,
      oldValue: opts.oldValue || null,
      newValue: opts.newValue || null,
      ipAddress: opts.ipAddress || null,
      userAgent: opts.userAgent || null
    }
  });
}

module.exports = { audit, auditCtx, auditInTransaction };

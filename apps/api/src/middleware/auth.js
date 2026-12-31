'use strict';

const jwt = require('jsonwebtoken');
const { prisma } = require('../lib/prisma');
const { safeErrorMessage, safeStackFrames } = require('../lib/redact');
const { PHOTO_AUDIENCE } = require('../lib/photo-token');

// While a password set by someone else is not yet changed (M35), only these stay open.
const OPEN_BEFORE_PASSWORD_CHANGE = new Set(['GET /api/auth/me', 'PATCH /api/auth/password', 'POST /api/auth/logout']);
const PASSWORD_CHANGE_REQUIRED = { error: 'Please choose your own password first.', code: 'PASSWORD_CHANGE_REQUIRED' };
// The super admin's own paths (the last one re-asks the person's password or admin key and reads
// no hospital). Every other signed-in path works inside one hospital.
const SUPER_ADMIN_PATHS = /^\/api\/(superadmin\/|auth\/|settings\/confirm-password$)/;

// JWT authentication — verifies token, attaches user to request
async function authenticateJWT(request, reply) {
  try {
    const token = request.headers.authorization?.replace('Bearer ', '');
    if (!token) return reply.code(401).send({ error: 'Unauthorized' });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    // A verified token without a user id is still an invalid session (401),
    // not a database failure (the lookup below would throw). A photo token opens photos only (M32).
    if (!decoded || typeof decoded.userId !== 'string' || decoded.aud === PHOTO_AUDIENCE) return reply.code(401).send({ error: 'Unauthorized' });

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, orgId: true, role: true, isActive: true, name: true, email: true, tokenInvalidBefore: true, mustChangePassword: true }
    });

    if (!user || !user.isActive) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }

    // Reject tokens issued before a password change
    if (user.tokenInvalidBefore && decoded.iat && decoded.iat < Math.floor(user.tokenInvalidBefore.getTime() / 1000)) {
      return reply.code(401).send({ error: 'Session expired. Please log in again.' });
    }

    if (user.mustChangePassword && !OPEN_BEFORE_PASSWORD_CHANGE.has(request.method + ' ' + request.routeOptions.url)) {
      return reply.code(403).send(PASSWORD_CHANGE_REQUIRED);
    }

    // For org-scoped users, verify their org is still active
    if (user.orgId) {
      const org = await prisma.organization.findUnique({
        where: { id: user.orgId },
        select: { status: true, dataResetInProgress: true }
      });
      if (!org || org.status !== 'ACTIVE') {
        return reply.code(403).send({ error: 'Organization is not active', code: 'ORG_INACTIVE' });
      }
      // Block non-superadmin requests during data reset
      if (org.dataResetInProgress && user.role !== 'SUPER_ADMIN') {
        return reply.code(503).send({ error: 'Organization data is being reset. Please wait and try again shortly.' });
      }
    }

    // A page says which hospital it was opened for (X-Org-Id, the super admin's "Enter"). A request
    // whose hospital does not match its sign-in is refused, so a page never acts in a hospital
    // other than the one it shows (owner review 29 Dec 2026).
    const targetOrgId = request.headers['x-org-id'];
    if (targetOrgId && user.role !== 'SUPER_ADMIN' && targetOrgId !== user.orgId) {
      return reply.code(403).send({ error: 'This page was opened for another hospital. Reload the page.', code: 'OTHER_HOSPITAL' });
    }

    // SUPER_ADMIN org context: allow operating on any org via X-Org-Id header
    if (user.role === 'SUPER_ADMIN') {
      let noHospital = 'Choose a hospital first';
      if (targetOrgId) {
        const org = await prisma.organization.findUnique({
          where: { id: targetOrgId },
          select: { status: true }
        });
        if (org && org.status === 'ACTIVE') {
          user.orgId = targetOrgId;
        } else {
          noHospital = 'This hospital is not active';
        }
      }
      // With no hospital, only its own paths: a hospital path would run with no hospital at all.
      if (!user.orgId && !SUPER_ADMIN_PATHS.test(request.routeOptions.url || '')) {
        return reply.code(400).send({ error: noHospital });
      }
    }

    request.user = user;
    request.signInExp = decoded.exp; // a photo token from /auth/me ends with this sign-in (lib/photo-token.js)
    request.signInIat = decoded.iat; // sign-out ends the sign-ins made up to this moment (routes/auth.js)

    // Throttled lastSeenAt update for LoginSession (once per 60s per user)
    const now = Date.now();
    const cacheKey = `ls_${user.id}`;
    if (!authenticateJWT._lastSeen) authenticateJWT._lastSeen = {};
    if (!authenticateJWT._lastSeen[cacheKey] || now - authenticateJWT._lastSeen[cacheKey] > 60000) {
      authenticateJWT._lastSeen[cacheKey] = now;
      prisma.loginSession.updateMany({
        where: { userId: user.id, logoutAt: null },
        data: { lastSeenAt: new Date() }
      }).catch((err) => request.log.warn({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'lastSeenAt update failed'));
    }
  } catch (err) {
    // Only a bad token is an invalid session (TokenExpiredError and
    // NotBeforeError extend JsonWebTokenError). Anything else - database
    // unavailable, Prisma pool timeout - is a temporary server problem: a 401
    // here made the frontend clear the token and log every user out.
    if (err instanceof jwt.JsonWebTokenError) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    request.log.error({ err: { type: err && err.name, code: err && err.code } }, 'authentication check failed: dependency unavailable');
    reply.header('Retry-After', '5');
    return reply.code(503).send({ error: 'Service temporarily unavailable', message: 'Please try again in a moment.' });
  }
}

// Role check factory — SUPER_ADMIN bypasses all role checks
function requireRole(...roles) {
  return async function (request, reply) {
    if (!request.user) return reply.code(403).send({ error: 'Forbidden' });
    if (request.user.role === 'SUPER_ADMIN') return;
    if (!roles.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
  };
}

module.exports = { authenticateJWT, requireRole, PASSWORD_CHANGE_REQUIRED };

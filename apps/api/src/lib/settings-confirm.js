'use strict';

// The password pass for hospital settings (routes/settings.js issues it, 15 minutes): every
// settings change needs it, and so does the hospital's logo upload (routes/locations.js).

const jwt = require('jsonwebtoken');
const { prisma } = require('./prisma');

// Its own signing key, so a password pass can never be used to sign in (and a sign-in token
// can never pass as a password check).
const confirmSecret = () => process.env.JWT_SECRET + ':settings-confirm';

const CONFIRM_REQUIRED = { error: 'Enter your password to change settings', code: 'CONFIRM_REQUIRED' };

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

module.exports = { confirmSecret, confirmed, CONFIRM_REQUIRED };

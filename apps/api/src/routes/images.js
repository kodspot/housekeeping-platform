'use strict';

const jwt = require('jsonwebtoken');
const { prisma } = require('../lib/prisma');
const { getFromR2 } = require('../lib/r2');
const { PHOTO_AUDIENCE } = require('../lib/photo-token');
const { PASSWORD_CHANGE_REQUIRED } = require('../middleware/auth');

async function imageRoutes(fastify, opts) {
  // Private image proxy — serves R2 images through the API
  // Auth via query param ?token=JWT (since <img> tags can't send headers): a photo token
  // (lib/photo-token.js, M32), or the full sign-in that pages cached on phones still send (rule 6).
  fastify.get('/images/*', async (request, reply) => {
    const token = request.query.token;
    if (!token) return reply.code(401).send({ error: 'Unauthorized' });

    let user, photo;
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      photo = !!decoded && decoded.aud === PHOTO_AUDIENCE ? decoded : null;
      const userId = photo ? decoded.sub : decoded && decoded.userId;
      if (typeof userId !== 'string') return reply.code(401).send({ error: 'Unauthorized' });
      user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, orgId: true, role: true, isActive: true, tokenInvalidBefore: true, mustChangePassword: true, org: { select: { status: true } } }
      });
      if (!user || !user.isActive) return reply.code(401).send({ error: 'Unauthorized' });
      // The same checks as every other request (middleware/auth.js; bug S6): a login from before
      // a password change or forced logout is over, and so is a suspended hospital's.
      if (user.tokenInvalidBefore && decoded.iat && decoded.iat < Math.floor(user.tokenInvalidBefore.getTime() / 1000)) {
        return reply.code(401).send({ error: 'Session expired. Please log in again.' });
      }
      if (user.orgId && (!user.org || user.org.status !== 'ACTIVE')) return reply.code(403).send({ error: 'Organization is not active' });
      if (user.mustChangePassword) return reply.code(403).send(PASSWORD_CHANGE_REQUIRED); // as every other request (M35)
    } catch (err) {
      // Bad token -> 401; database/pool failure -> 503 (temporary, not an auth failure).
      if (err instanceof jwt.JsonWebTokenError) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      request.log.error({ err: { type: err && err.name, code: err && err.code } }, 'image auth check failed: dependency unavailable');
      reply.header('Retry-After', '5');
      return reply.code(503).send({ error: 'Service temporarily unavailable' });
    }

    const key = request.params['*'];

    // Security: block path traversal and validate key format
    if (!key || key.includes('..') || !key.startsWith('uploads/')) {
      return reply.code(404).send({ error: 'Not found' });
    }

    // Org-scoped access: key format is uploads/{orgId}/filename
    // SUPER_ADMIN can access any org's images
    const parts = key.split('/');
    if (parts.length < 3) return reply.code(404).send({ error: 'Not found' });
    // A photo token is also bound to the hospital it was made for.
    if (user.role !== 'SUPER_ADMIN' && (parts[1] !== user.orgId || (photo && photo.orgId !== user.orgId))) {
      return reply.code(403).send({ error: 'Access denied' });
    }

    try {
      const response = await getFromR2(key);
      reply.header('Content-Type', response.ContentType || 'image/webp');
      reply.header('Cache-Control', 'private, max-age=3600');
      // A stored file is only ever a picture: opened directly, nothing in it may run or load.
      reply.header('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
      return reply.send(response.Body);
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
        return reply.code(404).send({ error: 'Image not found' });
      }
      throw err;
    }
  });
}

module.exports = imageRoutes;

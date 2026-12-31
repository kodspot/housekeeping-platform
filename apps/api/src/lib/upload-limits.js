'use strict';

const MB = 1024 * 1024;
const MAX_IMAGE_UPLOAD_MB = 20;
const MAX_IMAGE_UPLOAD_BYTES = MAX_IMAGE_UPLOAD_MB * MB;

// Uploads are read whole into memory (multipart attachFieldsToBody) before any sign-in or route
// check, so a few large bodies at once could fill the app's 400 MB container and stop every
// hospital (bug S14). Each multipart request's declared size is checked and counted in onRequest,
// before its body is read: at most maxRequestBytes per request and per address in flight, and
// totalBytes for everyone. Over that: 503 with Retry-After (the phone outbox retries on 503).
// Phones send photos of about 150 KB; five unshrunk desktop photos are about 60 MB.
// shortcut: counts the declared size (the upload library reads the raw request itself, so the bytes
// cannot be counted as they arrive); a request with no size is counted at the maximum.
const UPLOAD_LIMITS = { maxRequestBytes: 64 * MB, totalBytes: 128 * MB };

function addUploadBudget(fastify, { maxRequestBytes, totalBytes } = UPLOAD_LIMITS) {
  const held = Symbol('uploadBytesHeld');
  const byAddress = new Map();
  let total = 0;

  fastify.addHook('onRequest', async (request, reply) => {
    if (!(request.headers['content-type'] || '').toLowerCase().startsWith('multipart/')) return;
    const declared = Number(request.headers['content-length']);
    const size = Number.isFinite(declared) && declared >= 0 ? declared : maxRequestBytes;
    if (size > maxRequestBytes) {
      return reply.code(413).send({ error: `Upload too large (at most ${Math.round(maxRequestBytes / MB)} MB at once)` });
    }
    const mine = byAddress.get(request.ip) || 0;
    if (total + size > totalBytes || mine + size > maxRequestBytes) {
      reply.header('Retry-After', '5');
      return reply.code(503).send({ error: 'Server busy, please try again in a moment' });
    }
    total += size;
    byAddress.set(request.ip, mine + size);
    request[held] = size;
  });

  const release = async (request) => {
    const size = request[held];
    if (!size) return;
    request[held] = 0;
    total -= size;
    const left = (byAddress.get(request.ip) || 0) - size;
    if (left > 0) byAddress.set(request.ip, left); else byAddress.delete(request.ip);
  };
  fastify.addHook('onResponse', release);
  fastify.addHook('onRequestAbort', release);
}

module.exports = {
  MAX_IMAGE_UPLOAD_MB,
  MAX_IMAGE_UPLOAD_BYTES,
  UPLOAD_LIMITS,
  addUploadBudget
};

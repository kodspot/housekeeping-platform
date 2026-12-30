'use strict';

// How many API requests this process has answered since it started, and how many of them with
// a server error (5xx). Read through /api/health/live, so the check after each deploy can prove
// the server was really used and answered without errors: the request log is written only at
// LOG_LEVEL=info, and dev and production log warnings only. Health checks are not counted (the
// container's own check calls them all day). In memory: a restart starts from 0.

const counts = { requests: 0, errors5xx: 0 };

function countServed(fastify) {
  fastify.addHook('onResponse', async (request, reply) => {
    const url = (request.routeOptions && request.routeOptions.url) || '';
    if (!url.startsWith('/api/') || url.startsWith('/api/health')) return;
    counts.requests++;
    if (reply.statusCode >= 500) counts.errors5xx++;
  });
}

module.exports = { countServed, served: () => ({ ...counts }) };

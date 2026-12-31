const { prisma } = require('../lib/prisma');
const { served } = require('../lib/served');

// Readiness must answer before Docker's 10 s health-check timeout, so a hung
// or saturated database (Prisma waits up to 10 s for a pool connection)
// shows up as "timeout" instead of stalling the check.
const DB_CHECK_TIMEOUT_MS = parseInt(process.env.HEALTH_DB_TIMEOUT_MS, 10) || 3000;

async function checkDatabase() {
  let timer;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('database check timed out'), { code: 'HEALTH_TIMEOUT' })), DB_CHECK_TIMEOUT_MS);
      })
    ]);
    return 'connected';
  } catch (e) {
    return e && e.code === 'HEALTH_TIMEOUT' ? 'timeout' : 'disconnected';
  } finally {
    clearTimeout(timer);
  }
}

async function healthRoutes(fastify, opts) {
  // Readiness: the API can serve requests, i.e. its database answers.
  // Used by the Docker health check and the deploy workflow. Returns 503
  // when the database is unavailable (it used to return 200 "degraded").
  fastify.get('/health', { config: { rateLimit: false } }, async (request, reply) => {
    const dbStatus = await checkDatabase();
    const ready = dbStatus === 'connected';
    if (!ready) reply.code(503);
    return {
      status: ready ? 'ok' : 'unavailable',
      time: new Date().toISOString(),
      database: dbStatus,
      version: process.env.npm_package_version || '1.0.0'
    };
  });

  // Liveness: the process is running and responsive. No dependencies.
  fastify.get('/health/live', { config: { rateLimit: false } }, async () => ({
    status: 'ok',
    time: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
    commit: process.env.GIT_SHA || null, // the commit this image was built from (set by the deploy)
    served: served() // API requests answered since the start, and how many with a server error
  }));
}

module.exports = healthRoutes;

// Load env + validate before anything else
// Deployment: host networking + metadata auth for Vertex AI
const { APP_URL } = require('./src/config/env');
const { requestLogSerializer, safeErrorMessage, safeStackFrames } = require('./src/lib/redact');

const fastify = require('fastify')({
  trustProxy: true,
  ignoreTrailingSlash: true,
  genReqId: () => `req-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
  logger: {
    // LOG_LEVEL overrides; default: warn in production (no per-request lines), info elsewhere.
    level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'warn' : 'info'),
    // Request logs without query strings (image URLs carry ?token=<JWT>).
    serializers: { req: requestLogSerializer },
    transport: process.env.NODE_ENV !== 'production' ? {
      target: 'pino-pretty',
      options: { colorize: true }
    } : undefined
  }
});

// Lib modules — wire up loggers
const { prisma, connectWithRetry } = require('./src/lib/prisma');
const { setLogger: setR2Logger } = require('./src/lib/r2');
setR2Logger(fastify.log);

// Plugins
const { registerSecurityPlugins } = require('./src/plugins/security');
const { registerContentPlugins } = require('./src/plugins/content');

// Routes
const { registerRoutes } = require('./src/routes/register');

// Services
const { startCleanupScheduler } = require('./src/services/cleanup');

// Error handling & logging
const { logError, postToSlack, registerErrorHandlers } = require('./src/errors');
const { startMemoryWatch } = require('./src/lib/memory-watch');
const { checkEncryptionKey } = require('./src/services/encryption-key-check');

//==================== LIFECYCLE ====================
fastify.addHook('onClose', async () => {
  await prisma.$disconnect();
  fastify.log.info('Server shutting down, database disconnected');
});

//==================== STARTUP ====================
async function start() {
  try {
    await connectWithRetry(fastify.log);
    await registerSecurityPlugins(fastify);
    await registerContentPlugins(fastify);
    registerErrorHandlers(fastify);
    // Log container memory pressure with the requests in flight (before routes
    // are registered so its hooks apply to every route).
    startMemoryWatch(fastify, { alert: postToSlack });

    // Health, /api data routes and page routes (one shared list, also used by the route-list test)
    registerRoutes(fastify);

    await fastify.listen({
      port: parseInt(process.env.PORT) || 3000,
      // Bind to localhost only — Caddy (also on host network) reverse-proxies
      // to 127.0.0.1:3000. This prevents direct internet access to the API
      // port, even if GCP firewall rules allow port 3000.
      host: '127.0.0.1'
    });

    // Start background jobs (idle logins, leave accrual; photos and guest details are kept).
    // Their own logger writes info lines even when the app logs only warnings, so it is
    // visible that they ran.
    startCleanupScheduler(fastify.log.child({ job: 'background' }, { level: 'info' }));

    // A wrong DATA_ENCRYPTION_KEY (server move, mistyped setting) would otherwise go unnoticed:
    // stored Aadhaar numbers would show as scrambled text. Reported, never blocks the start.
    checkEncryptionKey(prisma).then((result) => {
      if (result === 'mismatch') {
        fastify.log.error('[encryption] DATA_ENCRYPTION_KEY does not decrypt stored data: check the key in .env (it must be the one the data was saved with)');
        logError(new Error('DATA_ENCRYPTION_KEY does not decrypt stored data (wrong key after a move or a settings change?)'));
      }
    }).catch((err) => fastify.log.error({ reason: safeErrorMessage(err) }, '[encryption] key check failed'));

    // Detect stale data-reset locks (crash recovery)
    try {
      const staleOrgs = await prisma.organization.findMany({
        where: { dataResetInProgress: true },
        select: { id: true, slug: true, name: true, dataResetStartedAt: true }
      });
      for (const org of staleOrgs) {
        fastify.log.warn(`[data-reset] STALE LOCK: org "${org.slug}" (${org.id}) — reset started at ${org.dataResetStartedAt}. A super admin can re-trigger the reset.`);
        logError(new Error(`Stale data-reset lock detected for org "${org.slug}" (started ${org.dataResetStartedAt}). Server restarted mid-reset.`));
      }
    } catch (err) {
      fastify.log.error(`[data-reset] Failed to check stale locks: ${err.message}`);
    }

    fastify.log.info(`Server listening at ${APP_URL}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

process.on('unhandledRejection', (reason, promise) => {
  fastify.log.error({ reason: safeErrorMessage(reason), stack: safeStackFrames(reason) }, 'Unhandled rejection');
  logError(reason instanceof Error ? reason : new Error(String(reason)));
});

start();

//==================== GRACEFUL SHUTDOWN ====================
['SIGINT', 'SIGTERM'].forEach((signal) => {
  process.on(signal, async () => {
    fastify.log.info(`Received ${signal}, starting graceful shutdown...`);
    try {
      await fastify.close();
      fastify.log.info('Server closed gracefully');
      process.exit(0);
    } catch (err) {
      fastify.log.error({ reason: safeErrorMessage(err), stack: safeStackFrames(err) }, 'Error during shutdown');
      process.exit(1);
    }
  });
});

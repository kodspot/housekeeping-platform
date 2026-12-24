'use strict';

// Year-long reports load hundreds of thousands of rows and build whole files in the one process
// every hospital shares (bug S15). At most one runs per hospital and two in all; the rest get 503
// with Retry-After, which the admin pages retry (public/js/app.js: GETs are retried on 503, and a
// 503 does not pause the whole page the way a 429 does).
// shortcut: counted in this process's memory; a shared counter when the app runs as several copies.
const RETRY_AFTER_SEC = 3;

function createHeavyGate({ perHospital = 1, total = 2 } = {}) {
  const held = Symbol('heavyReport');
  const running = new Map();
  let all = 0;

  const enter = async (request, reply) => {
    const key = (request.user && request.user.orgId) || 'none';
    const mine = running.get(key) || 0;
    if (mine >= perHospital || all >= total) {
      reply.header('Retry-After', String(RETRY_AFTER_SEC));
      return reply.code(503).send({ error: 'Another report is being prepared. Please try again in a moment.', code: 'REPORT_BUSY' });
    }
    running.set(key, mine + 1);
    all++;
    request[held] = key;
  };

  const leave = async (request) => {
    const key = request[held];
    if (key === undefined) return;
    request[held] = undefined;
    all--;
    const left = (running.get(key) || 1) - 1;
    if (left > 0) running.set(key, left); else running.delete(key);
  };

  return { enter, leave, routeOptions: { preHandler: [enter], onResponse: leave, onRequestAbort: leave } };
}

const heavyGate = createHeavyGate();

module.exports = { createHeavyGate, heavyGate };

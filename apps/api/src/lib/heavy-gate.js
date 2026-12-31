'use strict';

// Year-long reports load hundreds of thousands of rows and build whole files in the one process
// every hospital shares (bug S15). At most one runs per hospital and two in all; the rest get 503
// with Retry-After, which the admin pages retry (public/js/app.js: GETs are retried on 503, and a
// 503 does not pause the whole page the way a 429 does).
// shortcut: counted in this process's memory; a shared counter when the app runs as several copies.
const RETRY_AFTER_SEC = 3;
const SHORT_PERIOD_DAYS = 31;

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

  // Screens with a from/to period (Analytics, NABH preview): a month or less is everyday work and is
  // answered at once; longer periods queue like exports (H40 L4). A missing date is today, as the
  // routes read it; a bad date is refused by the route itself.
  const enterIfLong = async (request, reply) => {
    const { from, to } = request.query || {};
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
    const days = (Date.parse((to || today) + 'T00:00:00Z') - Date.parse((from || today) + 'T00:00:00Z')) / 86400000 + 1;
    if (days > SHORT_PERIOD_DAYS) return enter(request, reply);
  };

  return {
    enter, leave, enterIfLong,
    routeOptions: { preHandler: [enter], onResponse: leave, onRequestAbort: leave },
    longPeriodOptions: { preHandler: [enterIfLong], onResponse: leave, onRequestAbort: leave }
  };
}

const heavyGate = createHeavyGate();

module.exports = { createHeavyGate, heavyGate };

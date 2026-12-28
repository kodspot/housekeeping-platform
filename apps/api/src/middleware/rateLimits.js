'use strict';

const strictRateLimit = {
  max: parseInt(process.env.ADMIN_RATE_LIMIT_MAX) || 5,
  timeWindow: parseInt(process.env.ADMIN_RATE_LIMIT_WINDOW) || 900000,
  keyGenerator: (req) => req.ip
};

// A form field's value, whether the body is JSON or multipart (attachFieldsToBody).
const fieldOf = (v) => (v && typeof v === 'object' && 'value' in v ? v.value : v);

// Counted per address AND one more thing (the account, the room, the link): people who share
// an address (hospital Wi-Fi, a mobile network's shared address) must not use up each other's
// tries (bug S11, now that Caddy forwards the real address).
const byIpAnd = (pick) => (req) => `${req.ip}|${String(pick(req) || '').toLowerCase().slice(0, 200)}`;

// preHandler: the key needs the parsed body.
const loginRateLimit = {
  max: 10,
  timeWindow: 900000,
  hook: 'preHandler',
  // An admin-key login never reads the e-mail: one allowance per address, whatever e-mail is sent.
  keyGenerator: byIpAnd((req) => (fieldOf(req.body && req.body.adminKey) ? '#adminkey' : fieldOf(req.body && req.body.email)))
};

// One allowance per address across a whole group of routes, as an onRequest hook (before any
// body is read). Per-room / per-code keys give a script a fresh allowance for every made-up
// code (bug S13). Not @fastify/rate-limit's own handler: once one of its limiters has run on
// a request it skips the route's own limit, which would switch the per-room limits off.
// shortcut: one fixed one-minute window in this process's memory; a shared store when the app runs as several copies.
function perAddressLimit(max, windowMs = 60000) {
  const hits = new Map();
  let windowStart = Date.now();
  return async (req, reply) => {
    const now = Date.now();
    if (now - windowStart >= windowMs) { hits.clear(); windowStart = now; }
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);
    if (n > max) {
      const after = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
      reply.header('Retry-After', String(after));
      return reply.code(429).send({ statusCode: 429, error: 'Too Many Requests', message: `Rate limit exceeded. Retry in ${after} seconds`, retryAfter: after });
    }
  };
}

module.exports = {
  strictRateLimit,
  loginRateLimit,
  byIpAnd,
  fieldOf,
  perAddressLimit
};

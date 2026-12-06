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
  keyGenerator: byIpAnd((req) => fieldOf(req.body && req.body.email))
};

module.exports = {
  strictRateLimit,
  loginRateLimit,
  byIpAnd,
  fieldOf
};

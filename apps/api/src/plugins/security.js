'use strict';

const path = require('path');
const jwt = require('jsonwebtoken');
const { isProduction, APP_URL } = require('../config/env');
const { COOKIE_CONFIG } = require('../lib/security');
const { PHOTO_AUDIENCE } = require('../lib/photo-token');

async function registerSecurityPlugins(fastify) {
  // When the request came in, before its body (photos) is read: phone outbox records are
  // judged from this moment, as the phone measured its wait before sending (bug O1).
  fastify.addHook('onRequest', async (request) => { request.receivedAt = Date.now(); });

  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(url => url.trim())
    : [APP_URL];

  await fastify.register(require('@fastify/cors'), {
    origin: isProduction ? allowedOrigins : true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Org-Id']
  });

  await fastify.register(require('@fastify/helmet'), {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        scriptSrcAttr: ["'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
        mediaSrc: ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
    hsts: isProduction ? {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true
    } : false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
  });

  await fastify.register(require('@fastify/rate-limit'), {
    max: parseInt(process.env.RATE_LIMIT_MAX) || 1000,
    timeWindow: parseInt(process.env.RATE_LIMIT_WINDOW) || 60000,
    // Each signed-in user gets their own allowance; everyone else is counted by address.
    // The token is verified first: its opening characters are identical for every user
    // (so they cannot be the key), and a made-up token must not earn a fresh allowance.
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      // Photos carry the login in ?token= (an <img> cannot send headers): count them per user
      // too, or every phone on a hospital network shares one allowance (bug S8).
      const queryToken = !auth && req.url.startsWith('/api/images/') && req.query && typeof req.query.token === 'string' ? req.query.token : null;
      if ((auth && auth.startsWith('Bearer ')) || queryToken) {
        try {
          const claims = jwt.verify(queryToken || auth.slice(7), process.env.JWT_SECRET);
          // A photo token (lib/photo-token.js, M32) names its user in "sub".
          const userId = queryToken && claims.aud === PHOTO_AUDIENCE ? claims.sub : claims.userId;
          if (typeof userId === 'string') return 'user:' + userId;
        } catch { /* not a valid session: count by address */ }
      }
      return req.ip;
    },
    errorResponseBuilder: (req, context) => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: `Rate limit exceeded. Retry in ${context.after}`,
      retryAfter: context.after
    })
  });

  await fastify.register(require('@fastify/cookie'), {
    secret: process.env.COOKIE_SECRET || process.env.JWT_SECRET,
    parseOptions: COOKIE_CONFIG
  });
}

module.exports = { registerSecurityPlugins };

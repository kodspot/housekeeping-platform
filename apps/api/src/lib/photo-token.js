'use strict';

// Photo token (M32). Photo addresses carry their login in ?token= because an <img> cannot send
// headers; with the full 24-hour sign-in there, a copied photo link handed over the session.
// A photo token opens only /api/images/* of the user's hospital, for a few hours. It has no
// userId claim and carries the "images" audience, so every other API refuses it
// (middleware/auth.js). The images route still checks the user, the end of the login
// (tokenInvalidBefore) and the hospital on every photo (S6).

const jwt = require('jsonwebtoken');

const PHOTO_AUDIENCE = 'images';
const PHOTO_TOKEN_SECONDS = 6 * 3600;

// What /auth/login and /auth/me add to their answer: the token and its life in seconds
// (the page counts from its own clock, so a wrong phone clock does not matter).
function photoTokenFields(userId, orgId) {
  return {
    photoToken: jwt.sign({ sub: userId, orgId: orgId || null }, process.env.JWT_SECRET, { audience: PHOTO_AUDIENCE, expiresIn: PHOTO_TOKEN_SECONDS }),
    photoTokenExpiresIn: PHOTO_TOKEN_SECONDS
  };
}

module.exports = { PHOTO_AUDIENCE, PHOTO_TOKEN_SECONDS, photoTokenFields };

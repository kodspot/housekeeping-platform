'use strict';

// Photo token (M32). Photo addresses carry their login in ?token= because an <img> cannot send
// headers; with the full 24-hour sign-in there, a copied photo link handed over the session.
// A photo token opens only /api/images/* of the user's hospital, until its sign-in ends. It has no
// userId claim and carries the "images" audience, so every other API refuses it
// (middleware/auth.js). The images route still checks the user, the end of the login
// (tokenInvalidBefore) and the hospital on every photo (S6).

const jwt = require('jsonwebtoken');

const PHOTO_AUDIENCE = 'images';

// What /auth/login and /auth/me add to their answer: the token and its life in seconds
// (the page counts from its own clock, so a wrong phone clock does not matter).
// signInExp: the "exp" (seconds) of the sign-in it comes with. The photo token ends exactly then:
// a shorter life made photo addresses built when a page opened (a QR card's logo) stop working
// while the page's sign-in still held (review 28 Dec 2026); a longer one would outlive the login.
// signInIat: the start ("iat") of that sign-in, which the photo token takes too: a photo token
// asked for later (/auth/me) would otherwise count as newer than its sign-in and outlive its end.
function photoTokenFields(userId, orgId, signInExp, signInIat) {
  return {
    photoToken: jwt.sign({ sub: userId, orgId: orgId || null, exp: signInExp, ...(signInIat ? { iat: signInIat } : {}) }, process.env.JWT_SECRET, { audience: PHOTO_AUDIENCE }),
    photoTokenExpiresIn: Math.max(0, signInExp - Math.floor(Date.now() / 1000))
  };
}

module.exports = { PHOTO_AUDIENCE, photoTokenFields };

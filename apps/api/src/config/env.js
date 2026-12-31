'use strict';

const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '..', '..', '..', '.env') });

const REQUIRED_ENV = [
  "DATABASE_URL",
  "JWT_SECRET",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
  "ADMIN_KEY",
  "COOKIE_SECRET"
];

for (const key of REQUIRED_ENV) {
  // The Cloudflare account id only builds the R2 address; photos on another S3 store
  // (S3_ENDPOINT) do not need it (a cloud move, master audit M41).
  if (key === 'R2_ACCOUNT_ID' && process.env.S3_ENDPOINT) continue;
  if (!process.env[key]) {
    console.error(`Missing required env variable: ${key}`);
    process.exit(1);
  }
}

const isProduction = process.env.NODE_ENV === 'production';
const APP_URL = process.env.APP_URL || `http://localhost:${process.env.PORT || 3000}`;
// Printed QR codes and login posters carry this address for good.
if (isProduction && !process.env.APP_URL) {
  console.error(`WARNING: APP_URL is not set: QR codes and links will point at ${APP_URL}. Set APP_URL in .env.`);
}

// In production, enforce DATA_ENCRYPTION_KEY for PII safety (Aadhaar, blood group)
if (isProduction) {
  const dek = process.env.DATA_ENCRYPTION_KEY;
  if (!dek || dek.length !== 64 || !/^[0-9a-fA-F]+$/.test(dek)) {
    console.error('FATAL: DATA_ENCRYPTION_KEY must be a 64-character hex string in production. Worker PII would be stored in plaintext without it.');
    process.exit(1);
  }
}

module.exports = { REQUIRED_ENV, isProduction, APP_URL };

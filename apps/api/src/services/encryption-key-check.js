'use strict';

const { decryptField } = require('../lib/crypto');

// With a wrong DATA_ENCRYPTION_KEY (after a server move, or a mistyped setting) nothing noticed:
// Aadhaar numbers showed as scrambled text and saving a record encrypted that text again.
// Decrypts one stored value; the caller reports a mismatch. Reads across hospitals on purpose
// (a system check at start); nothing it reads leaves this function. orgId: tests only.
const ENCRYPTED = { contains: ':' }; // stored as iv:ciphertext:tag

async function checkEncryptionKey(prisma, { orgId } = {}) {
  if (!process.env.DATA_ENCRYPTION_KEY) return 'no-key';
  const scope = orgId ? { orgId } : {};
  const stored =
    (await prisma.worker.findFirst({ where: { ...scope, aadharNo: ENCRYPTED }, select: { aadharNo: true } }))?.aadharNo ||
    (await prisma.user.findFirst({ where: { ...scope, aadharNo: ENCRYPTED }, select: { aadharNo: true } }))?.aadharNo ||
    (await prisma.organization.findFirst({ where: { ...(orgId ? { id: orgId } : {}), aiApiKey: ENCRYPTED }, select: { aiApiKey: true } }))?.aiApiKey;
  if (!stored) return 'nothing-to-check';
  return decryptField(stored) === null ? 'mismatch' : 'ok';
}

module.exports = { checkEncryptionKey };

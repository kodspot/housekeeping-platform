'use strict';
// Runs inside the app's own image: every protected value (one per line on stdin) must open with this
// server's DATA_ENCRYPTION_KEY. Prints counts only, never a value.
const { decryptField } = require('/app/src/lib/crypto');

if (!/^[0-9a-f]{64}$/i.test(process.env.DATA_ENCRYPTION_KEY || '')) { console.log('no valid DATA_ENCRYPTION_KEY'); process.exit(1); }
const counts = { opened: 0, failed: 0, plain: 0 };
for (const value of require('fs').readFileSync(0, 'utf8').split('\n').filter(Boolean)) {
  if (value.split(':').length !== 3) { counts.plain++; continue; } // from before protection was added; the app shows it as it is
  const open = /^[0-9a-f]{24}:[0-9a-f]+:[0-9a-f]{32}$/i.test(value) ? decryptField(value) : null;
  counts[open ? 'opened' : 'failed']++;
}
console.log(JSON.stringify(counts));
process.exit(counts.failed ? 1 : 0);

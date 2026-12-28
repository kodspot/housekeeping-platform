'use strict';

// M39: with a wrong DATA_ENCRYPTION_KEY (after a server move, or a mistyped setting) the worker
// and supervisor screens showed the stored scrambled text as the Aadhaar number and blood group.
// Now they show a fixed placeholder, the server logs one error that never holds the stored text,
// and the stored value is left as it is (the right key still reads it).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { encryptField, decryptField, decryptWorkerPII, DECRYPT_FAILED } = require('../src/lib/crypto');

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const saved = process.env.DATA_ENCRYPTION_KEY;
afterEach(() => { process.env.DATA_ENCRYPTION_KEY = saved; if (saved === undefined) delete process.env.DATA_ENCRYPTION_KEY; });

function captureErrors(fn) {
  const real = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  try { return { result: fn(), lines }; } finally { console.error = real; }
}

test('wrong key: the screen gets a fixed placeholder, never the stored scrambled text (M39)', () => {
  process.env.DATA_ENCRYPTION_KEY = KEY_A;
  const aadhar = encryptField('123412341234');
  const blood = encryptField('B+');
  process.env.DATA_ENCRYPTION_KEY = KEY_B;
  const { result, lines } = captureErrors(() => [
    decryptWorkerPII({ name: 'Asha', aadharNo: aadhar, bloodGroup: blood }),
    decryptWorkerPII({ name: 'Ravi', aadharNo: aadhar, bloodGroup: null })
  ]);
  assert.deepEqual(result[0], { name: 'Asha', aadharNo: DECRYPT_FAILED, bloodGroup: DECRYPT_FAILED });
  assert.deepEqual(result[1], { name: 'Ravi', aadharNo: DECRYPT_FAILED, bloodGroup: null });
  assert.equal(lines.length, 1, 'one error line, not one per value');
  assert.match(lines[0], /DATA_ENCRYPTION_KEY/);
  for (const part of [...aadhar.split(':'), ...blood.split(':')]) assert.ok(!lines[0].includes(part), 'the log holds none of the stored text');

  process.env.DATA_ENCRYPTION_KEY = KEY_A;
  assert.equal(decryptField(aadhar), '123412341234', 'the stored value is untouched: the right key still reads it');
});

test('wrong key: decryptField still answers null (the start check and the AI key rely on it)', () => {
  process.env.DATA_ENCRYPTION_KEY = KEY_A;
  const v = encryptField('secret');
  process.env.DATA_ENCRYPTION_KEY = KEY_B;
  assert.equal(captureErrors(() => decryptField(v)).result, null);
});

test('the placeholder cannot be saved back: it is longer than the Aadhaar (20) and blood group (10) limits', () => {
  assert.ok(DECRYPT_FAILED.length > 20, DECRYPT_FAILED);
});

test('right key, plain old values and no key read as before', () => {
  process.env.DATA_ENCRYPTION_KEY = KEY_A;
  const aadhar = encryptField('123412341234');
  assert.deepEqual(decryptWorkerPII({ aadharNo: aadhar, bloodGroup: 'O-' }), { aadharNo: '123412341234', bloodGroup: 'O-' });
  delete process.env.DATA_ENCRYPTION_KEY;
  const { result } = captureErrors(() => decryptWorkerPII({ aadharNo: aadhar, bloodGroup: 'O-' }));
  assert.deepEqual(result, { aadharNo: aadhar, bloodGroup: 'O-' }, 'without a key nothing is decrypted (unchanged)');
});

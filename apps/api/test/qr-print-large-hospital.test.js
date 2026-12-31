'use strict';

// Bug C4: QR card printing failed for hospitals with more than 500 rooms. The print page sent
// every room id to POST /api/locations/qr-svgs in one call, the route refuses more than 500,
// so no QR came back and every card showed "Failed". With bulk room add (PR #152) hospitals
// grow past that. The page now asks for the QRs 100 rooms at a time.
// Scenario: an admin of a 1,201-room hospital opens QR printing and taps Generate.

const test = require('node:test');
const assert = require('node:assert/strict');
const { openPage } = require('./page-sandbox');

const ROUTE_MAX = 500; // z.array(...).max(500) in routes/locations.js, POST /locations/qr-svgs

function openQrPrint() {
  const calls = [];
  const sandbox = openPage('admin-qr-print.html', {
    answer: (req) => {
      if (req.url !== '/locations/qr-svgs') return null;
      calls.push(req.body.ids.length);
      if (req.body.ids.length > ROUTE_MAX) return { status: 400, body: { error: 'Validation failed' } };
      const svgs = {}, urls = {};
      for (const id of req.body.ids) {
        svgs[id] = '<svg>' + id + '</svg>';
        urls[id] = 'https://app.example.org/' + (req.body.type === 'attendance' ? 'a/' : 's/') + id;
      }
      return { body: { svgs, urls } };
    }
  });
  const { page } = sandbox;
  const made = [];
  page.HospitalQR = { generateCard: async (o) => { made.push(o); return { size: 1 }; } };
  page.URL = { createObjectURL: () => 'blob:card', revokeObjectURL() {} };
  page.updateCardUI = () => {};
  // No card tiles in the sandbox: a failed card is only counted.
  const getById = page.document.getElementById;
  page.document.getElementById = (id) => (id.startsWith('card-') ? null : getById(id));
  return { ...sandbox, calls, made };
}

const rooms = (n) => Array.from({ length: n }, (_, i) => ({ id: 'room-' + i, name: 'Room ' + i, type: 'ROOM', qrCode: 'QR' + i }));

test('1,201 rooms: every card gets its QR, in calls the server accepts', async () => {
  const { page, calls, made } = openQrPrint();
  const locs = rooms(1201);
  const done = await page.genLocationCards('room', locs, { qrType: 'scan', theme: 'cleanBlue' }, 0, locs.length);
  assert.equal(page._failCount, 0, 'no card failed');
  assert.equal(done, 1201);
  assert.equal(Object.keys(page.SEC.room.blobs).length, 1201);
  assert.deepEqual(made.map((o) => o.qrSvg), locs.map((l) => '<svg>' + l.id + '</svg>'), 'each card has its own room\'s QR');
  assert.ok(calls.every((n) => n <= 100), 'at most 100 rooms per call: ' + calls.join(','));
  assert.equal(calls.reduce((a, n) => a + n, 0), 1201, 'each room asked for once');
});

test('a small hospital still makes one call', async () => {
  const { page, calls } = openQrPrint();
  const locs = rooms(7);
  await page.genLocationCards('room', locs, { qrType: 'scan' }, 0, locs.length);
  assert.deepEqual(calls, [7]);
  assert.equal(page._failCount, 0);
});

test('one failed call fails only its own cards', async () => {
  const { page } = openQrPrint();
  let n = 0;
  const apiFetch = page.App.apiFetch;
  page.App.apiFetch = (url, opts) => (url === '/locations/qr-svgs' && ++n === 2 ? Promise.resolve(null) : apiFetch(url, opts));
  const locs = rooms(250);
  await page.genLocationCards('room', locs, { qrType: 'scan' }, 0, locs.length);
  assert.equal(page._failCount, 100);
  assert.equal(Object.keys(page.SEC.room.blobs).length, 150);
});

// Bug C5: the address printed under the QR was https://<slug>.kodspot.com/<code>, which goes
// nowhere. The card now prints the address the QR encodes, as the server reports it.
test('each card prints the address its QR encodes', async () => {
  const { page, made } = openQrPrint();
  const locs = rooms(3);
  await page.genLocationCards('room', locs, { qrType: 'scan' }, 0, 3);
  await page.genLocationCards('att', locs, { qrType: 'attendance' }, 3, 6);
  assert.deepEqual(made.map((o) => o.ctaUrl), [
    ...locs.map((l) => 'https://app.example.org/s/' + l.id),
    ...locs.map((l) => 'https://app.example.org/a/' + l.id)
  ]);
});

test('an older server without addresses leaves the card to its own text (no crash)', async () => {
  const { page, made } = openQrPrint();
  const apiFetch = page.App.apiFetch;
  page.App.apiFetch = async (url, opts) => {
    const res = await apiFetch(url, opts);
    if (url !== '/locations/qr-svgs') return res;
    const body = await res.json();
    return { ok: true, status: 200, json: async () => ({ svgs: body.svgs }) };
  };
  await page.genLocationCards('room', rooms(2), { qrType: 'scan' }, 0, 2);
  assert.equal(page._failCount, 0);
  assert.deepEqual(made.map((o) => o.ctaUrl), [undefined, undefined]);
});

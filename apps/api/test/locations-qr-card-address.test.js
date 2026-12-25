'use strict';

// Bug C5, second page: the room/floor QR card on the Locations page (downloaded and printed)
// showed https://<slug>.kodspot.com/<code>, an address that goes nowhere, because the page gave
// the card no address. GET /locations/:id/qr-image now reports the address its QR encodes in
// the X-QR-Url header (body unchanged) and the page prints that.
// Scenario: an admin opens a room's QR on the Locations page and downloads the card.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { openPage } = require('./page-sandbox');

// The page's start-up chains .then() on App.getOrgModules(); give it the promise app.js gives.
function openLocationsPage() {
  const run = vm.runInContext;
  vm.runInContext = (code, ctx, opts) => { ctx.App.getOrgModules = async () => []; return run(code, ctx, opts); };
  try { return openPage('admin-locations.html'); } finally { vm.runInContext = run; }
}

function openLocations(headers) {
  const sandbox = openLocationsPage();
  const { page } = sandbox;
  const made = [];
  page.HospitalQR = { generateCard: async (o) => { made.push(o); return { size: 1 }; } };
  page.URL = { createObjectURL: () => 'blob:card', revokeObjectURL() {} };
  page.App.apiFetch = async (url) => {
    if (url !== '/locations/room-1/qr-image') return null;
    return { ok: true, status: 200, text: async () => '<svg>room-1</svg>', headers: { get: (h) => headers[h.toLowerCase()] || null } };
  };
  return { page, made };
}

test('the Locations page card prints the address its QR encodes', async () => {
  const { page, made } = openLocations({ 'x-qr-url': 'https://app.example.org/s/QR1' });
  await page.showQR('room-1', 'Room 1', 'QR1');
  assert.equal(made.length, 1);
  assert.equal(made[0].qrSvg, '<svg>room-1</svg>');
  assert.equal(made[0].ctaUrl, 'https://app.example.org/s/QR1');
});

test('an older server without the header leaves the card to its own text (no crash)', async () => {
  const { page, made } = openLocations({});
  await page.showQR('room-1', 'Room 1', 'QR1');
  assert.equal(made.length, 1);
  assert.equal(made[0].ctaUrl, undefined);
});

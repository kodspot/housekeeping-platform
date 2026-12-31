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

// Review 28 Dec 2026 (admin-setup-logo-photo-token): the page read the hospital's logo once when
// it opened and kept that photo address, so a logo changed later (Settings in another tab, the
// super admin) and a photo address whose token had run out both left the card without a logo.
// Scenario: the Locations page is open; meanwhile the logo is replaced; the admin opens a room's QR.
test('the card shows the hospital logo as it is when the card is made, with a fresh photo address', async () => {
  let logo = '/images/uploads/org-1/old.webp';
  let made = 0;
  const run = vm.runInContext;
  vm.runInContext = (code, ctx, opts) => {
    ctx.App.getOrgModules = async () => [];
    ctx.App.getOrgSlug = () => 'demo';
    ctx.App.imgUrl = (src) => '/api' + src + '?token=t' + (++made);
    ctx.App.apiFetch = async (url) => (url === '/org/demo' ? { ok: true, status: 200, json: async () => ({ name: 'Demo City', type: 'HOSPITAL', logoUrl: logo }) } : null);
    return run(code, ctx, opts);
  };
  let sandbox;
  try { sandbox = openPage('admin-locations.html'); } finally { vm.runInContext = run; }
  const { page } = sandbox;
  await sandbox.settle();
  logo = '/images/uploads/org-1/new.webp';
  const cards = [];
  page.HospitalQR = { generateCard: async (o) => { cards.push(o); return { size: 1 }; } };
  page.URL = { createObjectURL: () => 'blob:card', revokeObjectURL() {} };
  const orgAnswer = page.App.apiFetch;
  page.App.apiFetch = async (url) => (url === '/locations/room-1/qr-image'
    ? { ok: true, status: 200, text: async () => '<svg/>', headers: { get: () => null } }
    : orgAnswer(url));
  await page.showQR('room-1', 'Room 1', 'QR1');
  assert.equal(cards.length, 1);
  assert.match(cards[0].logoUrl, /^\/api\/images\/uploads\/org-1\/new\.webp\?token=t\d+$/);
  assert.equal(cards[0].orgName, 'Demo City');
  const before = cards[0].logoUrl;
  await page.showQR('room-1', 'Room 1', 'QR1');
  assert.notEqual(cards[1].logoUrl, before, 'the photo address is built again for each card');
});

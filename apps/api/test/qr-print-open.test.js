'use strict';

// BUGS.md Q2 and P13 (owner review 29 Dec 2026): "Print QR" opens the print page like every other
// menu link, and the print page reads its sign-in like every other page.
// P13: "Print QR" did nothing when the hospital's or the admin's name had a character outside
// Latin-1 (a curly apostrophe, Devanagari).

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { openPage } = require('./page-sandbox');

// Opens a page with the browser prepared first (what it holds, the address it was opened with).
function openPrepared(page, prepare) {
  const run = vm.runInContext;
  vm.runInContext = (code, ctx, opts) => { prepare(ctx); return run(code, ctx, opts); };
  try { return openPage(page); } finally { vm.runInContext = run; }
}

const browserStore = (held = {}) => {
  const map = new Map(Object.entries(held));
  return { map, api: { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) } };
};

test('Print QR opens the print page by its plain address, also for a name outside Latin-1', () => {
  const held = browserStore({ token: 'admin-token', user: JSON.stringify({ id: 'a1', name: 'डॉ. राव', role: 'ADMIN' }), orgName: 'St Mary’s' });
  const { page } = openPrepared('admin-locations.html', (ctx) => {
    ctx.localStorage = held.api;
    ctx.btoa = (s) => { if ([...s].some((c) => c.charCodeAt(0) > 255)) throw new Error('InvalidCharacterError'); return Buffer.from(s, 'latin1').toString('base64'); };
    ctx.App.getOrgModules = async () => [];
    ctx.App.orgPath = (p) => '/city/hk/' + p;
  });
  page.openQRPrint();
  assert.equal(page.location.href, '/city/hk/admin-qr-print');
});

test('the print page takes nothing from its address', () => {
  const held = browserStore({ token: 'admin-token' });
  const carried = { token: 'other-token', user: JSON.stringify({ id: 'x', role: 'ADMIN' }), orgSlug: 'other', 'attMode:city': 'off' };
  openPrepared('admin-qr-print.html', (ctx) => {
    ctx.localStorage = held.api;
    ctx.atob = (s) => Buffer.from(s, 'base64').toString('latin1');
    ctx.history = { replaceState() {} };
    ctx.location.hash = '#s=' + Buffer.from(JSON.stringify(carried), 'latin1').toString('base64');
  });
  assert.deepEqual([...held.map.entries()], [['token', 'admin-token']]);
});

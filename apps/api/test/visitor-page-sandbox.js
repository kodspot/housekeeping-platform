'use strict';

// Runs the inline script of a visitor page (public/attendance.html, public/scan.html: these
// pages skip app.js to stay light) in a small fake browser, so node tests can drive the page's
// own code with a fake fetch and localStorage. Elements are plain objects found by id.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeEl() {
  const handlers = {};
  return {
    handlers, style: {}, dataset: {}, value: '', checked: false, videoWidth: 640, videoHeight: 480,
    classList: { add() {}, remove() {}, contains: () => false },
    addEventListener(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    removeAttribute() {},
    querySelector: () => null,
    getContext: () => new Proxy({}, { get: () => () => {} }),
    toBlob(cb) { cb(new Blob(['jpeg'], { type: 'image/jpeg' })); }
  };
}

function openPage(file, { pathname, fetch, store = new Map() }) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const els = new Map();
  const el = (id) => { if (!els.has(id)) els.set(id, fakeEl()); return els.get(id); };
  const logged = [];
  const sandbox = {
    console: { log() {}, info() {}, warn: (...a) => logged.push(a), error: (...a) => logged.push(a) },
    location: { pathname, href: '' },
    navigator: { onLine: true, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    document: { getElementById: el, createElement: fakeEl, querySelector: () => null },
    URL: { createObjectURL: () => 'blob:photo', revokeObjectURL() {} },
    FormData, Blob,
    addEventListener() {},
    fetch
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox, { filename: file });
  return { el, store, logged };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tick = () => new Promise((r) => setTimeout(r, 20));

module.exports = { openPage, json, tick };

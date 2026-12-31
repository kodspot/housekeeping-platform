'use strict';

// Runs the inline script of a visitor page (public/attendance.html, public/scan.html,
// public/review.html: these pages skip app.js to stay light) in a small fake browser, so node
// tests can drive the page's own code with a fake fetch and localStorage. Elements are plain
// objects found by id.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeEl() {
  const handlers = {};
  return {
    handlers, style: {}, dataset: {}, value: '', checked: false, videoWidth: 640, videoHeight: 480,
    // As in a browser, text set here reads back escaped from innerHTML (the pages' esc() relies on it).
    get textContent() { return this._text; },
    set textContent(v) { this._text = v; this.innerHTML = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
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
  const alerts = [];
  const handlers = {};
  const sandbox = {
    alert: (m) => alerts.push(m),
    console: { log() {}, info() {}, warn: (...a) => logged.push(a), error: (...a) => logged.push(a) },
    location: { pathname, href: '' },
    navigator: { onLine: true, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    document: { getElementById: el, createElement: fakeEl, querySelector: () => null },
    URL: { createObjectURL: () => 'blob:photo', revokeObjectURL() {} },
    FormData, Blob,
    // Window events ('online', 'pagehide') are kept so a test can fire them: fire('online').
    addEventListener(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    fetch
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox, { filename: file });
  const fire = (type) => (handlers[type] || []).forEach((fn) => fn({ type }));
  return { el, store, logged, alerts, window: sandbox, fire };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tick = () => new Promise((r) => setTimeout(r, 20));

module.exports = { openPage, json, tick };

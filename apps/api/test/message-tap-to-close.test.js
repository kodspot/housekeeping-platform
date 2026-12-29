'use strict';

// Owner review 29 Dec 2026, issue 8 (BUGS.md Q10): a message ("toast") on the phone lay over the
// top bar (menu, bell, profile) for 4-5 seconds and could not be closed: taps on it did nothing.
// A tap now closes it at once, a new-ticket message opens the bell list, and messages sit below
// the top bar. Runs public/js/app.js in a small pretend browser that keeps the elements it makes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'design-system.css'), 'utf8');

function loadApp() {
  const made = [];
  const timers = [];
  const absorb = () => new Proxy(function () {}, {
    get(_t, prop) { return prop === Symbol.toPrimitive ? () => '' : prop === 'then' ? undefined : prop === 'length' ? 0 : absorb(); },
    set() { return true; }, apply() { return absorb(); }
  });
  const element = () => {
    let text = '';
    const el = {
      className: '', children: [], handlers: {}, removed: false, classes: new Set(), html: '',
      set textContent(v) { text = String(v); }, get textContent() { return text; },
      set innerHTML(v) { el.html = String(v); },
      get innerHTML() { return el.html || text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
      classList: { add: (c) => el.classes.add(c), remove: (c) => el.classes.delete(c), toggle() {}, contains: (c) => el.classes.has(c) },
      style: {}, setAttribute() {}, appendChild(c) { el.children.push(c); }, remove() { el.removed = true; },
      addEventListener(type, fn) { el.handlers[type] = fn; }, querySelector: () => null
    };
    made.push(el);
    return el;
  };
  const document = new Proxy({ createElement: element, body: element() }, { get: (t, p) => (p in t ? t[p] : absorb()) });
  const sandbox = {
    console, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname: '/city/hk/supervisor-tickets', href: '', search: '', hash: '' }, navigator: { userAgent: 'node-test', onLine: true },
    document, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, fetch: async () => new Response('{}')
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'app.js' });
  const toasts = () => made.filter((e) => /^toast toast-/.test(e.className));
  return { App: sandbox.App, toasts, timers, runTimers: (upTo) => timers.splice(0).filter((t) => t.ms <= upTo).forEach((t) => t.fn()) };
}

test('a tap closes the message at once; it does not have to be waited out', () => {
  const { App, toasts, runTimers } = loadApp();
  App.toast('Ticket assigned: Tap leaking in Ward 2', 'info', 5000);
  const el = toasts()[0];
  assert.equal(typeof el.handlers.click, 'function', 'the message answers a tap');
  el.handlers.click();
  assert.ok(el.classes.has('removing'));
  runTimers(300); // only the short fade, not the 5 seconds
  assert.equal(el.removed, true);
});

test('left alone, a message still goes by itself after its time', () => {
  const { App, toasts, runTimers } = loadApp();
  App.toast('Saved', 'success');
  runTimers(4000);
  runTimers(300);
  assert.equal(toasts()[0].removed, true);
});

test('a message can carry what its tap opens (the new-ticket message opens the bell list)', () => {
  const { App, toasts } = loadApp();
  let opened = 0;
  App.toast('New ticket', 'info', 5000, () => { opened++; });
  toasts()[0].handlers.click();
  toasts()[0].handlers.click(); // a second tap on a closing message does nothing more
  assert.equal(opened, 1);
  assert.match(SOURCE, /toast\(icon \+ ' ' \+ \(n\.title \|\| 'New notification'\), 'info', 5000, _openNotifPanel\)/);
});

test('messages sit below the top bar (56px), also on phones, so the menu, bell and profile stay free', () => {
  const tops = [...CSS.matchAll(/\.toast-wrap\s*\{[^}]*?top:\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(tops.length >= 2, 'the base rule and the notched-phone rule');
  for (const top of tops) assert.match(top, /^calc\(56px \+ /, top);
  assert.match(CSS, /\.topbar\s*\{[^}]*height:\s*56px/);
});

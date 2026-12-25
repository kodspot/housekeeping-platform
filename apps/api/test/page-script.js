'use strict';

// Runs a page's own inline <script> in node with a stand-in App and DOM, so page logic
// (sorting, pop-ups, wording) is tested as the page has it, without a browser.
// Every element the page asks for by id is a plain object; the test reads back what the
// page wrote into it (innerHTML, textContent). Anything else the page touches is absorbed.
// Timers never fire: the test calls the page's functions itself.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Absorbs any DOM access (classList, style, addEventListener, querySelectorAll ...).
function fakeNode() {
  const fn = function () {};
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;
      if (prop === 'length') return 0;
      return fakeNode();
    },
    set() { return true; },
    apply() { return fakeNode(); }
  });
}

// Known parts of an object are real; the rest is absorbed.
const absorbing = (known) => new Proxy(known, { get: (t, p) => (p in t ? t[p] : fakeNode()) });

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * loadPage('supervisor-tickets.html', { respond: (url) => body }) runs the page's inline
 * script. Every API call (App.supFetch / App.apiFetch / fetch) gets 200 with respond(url),
 * or a failed answer (503) when respond(url) returns null.
 * Returns { page, el, calls, chimes }: page holds the page's globals (functions and vars).
 */
function loadPage(file, { respond = () => ({}), pathname = '/' + file } = {}) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const elements = {};
  const el = (id) => elements[id] || (elements[id] = {
    id, innerHTML: '', textContent: '', value: '', style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    querySelectorAll: () => [], addEventListener() {}
  });
  const calls = [];
  const chimes = [];
  const apiFetch = async (url) => {
    calls.push(url);
    const body = respond(url);
    // Like the app's own answers, these say they are JSON (pages may check before reading, M57).
    const headers = { get: (name) => (/^content-type$/i.test(name) ? 'application/json; charset=utf-8' : null) };
    return body === null ? { ok: false, status: 503, headers, json: async () => ({}) } : { ok: true, status: 200, headers, json: async () => body };
  };
  const App = absorbing({
    $: el,
    esc: (s) => (s ? escHtml(s) : ''),
    initSupervisor: () => true,
    initAdmin: () => true,
    supFetch: apiFetch,
    apiFetch,
    hasModule: async () => false,
    playNotifChime: () => { chimes.push(true); },
    fmtDate: String,
    fmtDateShort: String,
    imgUrl: String
  });
  const document = absorbing({
    getElementById: el,
    createElement: () => ({ set textContent(v) { this.innerHTML = escHtml(v); }, innerHTML: '' })
  });
  const page = {
    App, document, console, Date, Math, JSON, Promise, URLSearchParams,
    location: { pathname, search: '', origin: 'http://localhost' },
    history: fakeNode(), navigator: { onLine: true, clipboard: fakeNode() },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: apiFetch, alert() {},
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}
  };
  page.window = page;
  vm.createContext(page);
  for (const s of scripts) vm.runInContext(s, page, { filename: file });
  return { page, el, calls, chimes };
}

// Lets the page's pending fetches (and the code after them) finish.
const settle = () => new Promise((r) => setTimeout(r, 0));

module.exports = { loadPage, settle };

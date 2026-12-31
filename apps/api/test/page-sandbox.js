'use strict';

// Runs a page's own script (the last inline <script> of public/<page>) in node, with a
// pretend browser just big enough for the page logic: elements by id (value, innerHTML,
// style), the checkboxes a page writes into an element, the App helpers pages call (any
// other App helper is a no-op) and server answers chosen by the test. No layout, no CSS.
// Same idea as frontend-logout.test.js, for a page instead of app.js. Used by *-page.test.js.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readPage = (page) => fs.readFileSync(path.join(__dirname, '..', 'public', page), 'utf8');
const unescapeAttr = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// A tag's attributes as written: name -> value ('' for a bare one such as "checked").
function attrs(tag) {
  const out = {};
  for (const a of tag.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)) out[a[1].toLowerCase()] = a[2] === undefined ? '' : unescapeAttr(a[2]);
  return out;
}

function element(id) {
  let html = '';
  let value = '';
  let inputs = null;
  const el = {
    id, textContent: '', checked: false, disabled: false, options: [], selectedIndex: -1,
    style: {}, dataset: {}, listeners: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    get value() { return value; },
    set value(v) { value = v == null ? '' : String(v); }, // a browser keeps input values as text
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); inputs = null; },
    insertAdjacentHTML(_where, more) { el.innerHTML = html + more; },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    // Only "input[type=...]": the inputs written into this element, kept until it is rewritten.
    querySelectorAll(selector) {
      const want = /^input\[type=(\w+)\]$/.exec(selector);
      if (!want) return [];
      inputs = inputs || [...html.matchAll(/<input\b([^>]*)>/g)].map((m) => {
        const a = attrs(m[1]);
        return { type: a.type, name: a.name, id: a.id, value: a.value || '', checked: 'checked' in a, onchange: a.onchange || '' };
      });
      return inputs.filter((i) => i.type === want[1]);
    },
    querySelector: () => null, closest: () => null, getAttribute: () => null,
    removeEventListener() {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, remove() {}, reset() {}, focus() {}, blur() {}, click() {}
  };
  return el;
}

// answer({ url, method, body }) -> { status, body } for the server's answer, or null for no network.
function openPage(page, { answer = () => null } = {}) {
  const scripts = [...readPage(page).matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const elements = new Map();
  const $ = (id) => { if (!elements.has(id)) elements.set(id, element(id)); return elements.get(id); };
  const requests = [];
  const toasts = [];
  const fetchFake = async (url, opts = {}) => {
    const req = { url, method: (opts.method || 'GET').toUpperCase(), body: opts.body ? JSON.parse(opts.body) : undefined };
    requests.push(req);
    const res = answer(req);
    if (!res) return null; // what App.apiFetch / App.supFetch give when the network fails
    const status = res.status || 200;
    return { ok: status < 300, status, json: async () => JSON.parse(JSON.stringify(res.body === undefined ? {} : res.body)) };
  };
  const helpers = {
    $,
    esc: (s) => (s ? String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') : ''),
    escJs: (s) => String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n'),
    initAdmin: () => true, initSupervisor: () => true, getAttendanceMode: async () => 'basic',
    apiFetch: fetchFake, supFetch: fetchFake,
    // As app.js: the answer's JSON, or null. Goes through App.apiFetch as a test may have replaced it.
    apiFetchJson: async (url, opts) => { const r = await helpers.apiFetch(url, opts); return r && r.ok ? r.json() : null; },
    toast: (msg, type) => { toasts.push({ msg, type }); }
  };
  const sandbox = {
    App: new Proxy(helpers, { get: (t, k) => (k in t ? t[k] : () => undefined) }),
    console, Date: globalThis.Date, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, URL, URLSearchParams,
    location: { search: '', pathname: '/', href: '' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { onLine: true, userAgent: 'node-test' },
    document: {
      getElementById: $, querySelectorAll: () => [], querySelector: () => null, createElement: () => element(''),
      addEventListener() {}, body: element('body'), documentElement: element('html')
    },
    addEventListener() {}, removeEventListener() {}, confirm: () => true, alert() {}, history: { replaceState() {} }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scripts[scripts.length - 1][1], sandbox, { filename: page });
  return {
    page: sandbox, $, requests, toasts,
    // Lets the page's start-up (a few awaited answers) finish.
    settle: () => new Promise((resolve) => setTimeout(resolve, 20)),
    // A tap on a checkbox: flips it and runs its onchange, as a browser does.
    tap(input) {
      input.checked = !input.checked;
      if (input.onchange) vm.runInContext('(function () {\n' + input.onchange + '\n})', sandbox).call(input);
    }
  };
}

module.exports = { openPage, readPage };

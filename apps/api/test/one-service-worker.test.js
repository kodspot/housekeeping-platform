'use strict';

// Bug U3: module pages registered two service workers, /sw.js (cache kodspot-v91) and
// /{org}/{mod}/sw.js (cache kodspot-hk-v10). Each, when it started, deleted every cache but its
// own, so neither kept the "you are offline" page (measured 2026-12-06). The module worker's
// pre-load list was also typed by hand and months behind the pages (app.js v21, CSS v16).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit',
  JWT_SECRET: 'unit-test-only', COOKIE_SECRET: 'unit-test-only', ADMIN_KEY: 'unit-test-only',
  R2_ACCOUNT_ID: 'x', R2_ACCESS_KEY_ID: 'x', R2_SECRET_ACCESS_KEY: 'x', R2_BUCKET_NAME: 'x'
});

const { prisma } = require('../src/lib/prisma');
prisma.organization.findUnique = async ({ where }) => (where.slug === 'city' ? { id: 'org-city', status: 'ACTIVE', enabledModules: ['hk'] } : null);

const PUBLIC = path.join(__dirname, '..', 'public');

async function moduleWorker() {
  const app = require('fastify')({ logger: false });
  await require('../src/plugins/content').registerContentPlugins(app);
  app.register(require('../src/routes/pages'));
  await app.ready();
  const res = await app.inject({ url: '/city/hk/sw.js' });
  await app.close();
  assert.equal(res.statusCode, 200);
  return res.body;
}

// Runs a worker's code with fake caches and returns the caches its "activate" deletes.
async function deletedOnActivate(code, keys) {
  const handlers = {};
  const deleted = [];
  const self = { addEventListener: (type, fn) => { handlers[type] = fn; }, skipWaiting() {}, clients: { claim() {} }, location: { origin: 'http://localhost' } };
  const caches = { keys: async () => keys, delete: async (k) => { deleted.push(k); return true; } };
  vm.runInNewContext(code, { self, caches, URL, Response, Promise, console, setTimeout, clearTimeout, Date, Number });
  let done;
  handlers.activate({ waitUntil: (p) => { done = p; } });
  await done;
  return deleted;
}

const OTHERS = ['kodspot-v91', 'kodspot-v90', 'kodspot-hk-v10', 'kodspot-ele-v10', 'kodspot-answers'];

test('the module worker pre-loads the offline page and the supervisor screens\' shared files at the versions those pages use', async () => {
  const code = await moduleWorker();
  const inWorker = [...code.matchAll(/["'](\/(?:js|css)\/[\w.-]+\.(?:js|css)\?v=\d+)["']/g)].map((m) => m[1]).sort();
  const inPages = [...new Set(['supervisor-scan.html', 'supervisor-clean.html'].flatMap((page) =>
    [...fs.readFileSync(path.join(PUBLIC, page), 'utf8').matchAll(/(?:src|href)="(\/(?:js|css)\/[\w.-]+\.(?:js|css)\?v=\d+)"/g)].map((m) => m[1])))].sort();
  assert.ok(inPages.length >= 2, 'found the shared files');
  assert.deepEqual(inWorker, inPages);
  assert.match(code, /["']\/offline\.html["']/);
});

// Review shared-root-sw-stale-preload: the root /sw.js pre-loaded app.js?v=23 and design-system.css?v=17
// while every page loaded v=36 and v=18; its list is typed by hand, so check it against the pages.
test('the root worker pre-loads shared files at the versions the pages use', () => {
  const root = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
  const listed = [...root.matchAll(/'(\/(?:js|css)\/[\w.-]+\.(?:js|css))\?v=(\d+)'/g)];
  assert.ok(listed.length >= 2, 'found the pre-loaded files');
  const pages = fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.html')).map((f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8')).join('\n');
  for (const [, file, v] of listed) {
    const used = [...new Set([...pages.matchAll(new RegExp(`(?:src|href)="${file.replace(/[.]/g, '\\.')}\\?v=(\\d+)"`, 'g'))].map((m) => m[1]))];
    assert.deepEqual(used, [v], `${file}: pages load ?v=${used.join(', ')}, the root worker pre-loads ?v=${v}`);
  }
});

test('the module worker\'s cache is named after its pre-load list, so a new version starts a new cache', async () => {
  const code = await moduleWorker();
  const list = JSON.parse(code.match(/cache\.addAll\((\[[^\]]*\])\)/)[1]);
  const tag = crypto.createHash('sha256').update(list.join()).digest('hex').slice(0, 10);
  assert.match(code, new RegExp(`const CACHE_NAME = 'kodspot-hk-${tag}';`));
});

test('each worker deletes only its own old caches, never the other worker\'s', async () => {
  const code = await moduleWorker();
  const name = code.match(/const CACHE_NAME = '([^']+)'/)[1];
  assert.deepEqual(await deletedOnActivate(code, [...OTHERS, name]), ['kodspot-hk-v10'], 'module worker');
  const root = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
  const rootName = root.match(/const CACHE_NAME = '([^']+)'/)[1];
  const rootDeleted = await deletedOnActivate(root, [...OTHERS.filter((k) => k !== rootName), rootName, name]);
  assert.deepEqual(rootDeleted, OTHERS.filter((k) => /^kodspot-v\d+$/.test(k) && k !== rootName), 'root worker');
});

// app.js in a minimal fake browser (as frontend-logout.test.js), recording worker registrations.
function loadApp(pathname, { failRegister = false } = {}) {
  const registered = [];
  const warned = [];
  const fakeNode = () => new Proxy(function () {}, {
    get: (_t, prop) => (prop === Symbol.toPrimitive ? () => '' : prop === 'then' ? undefined : prop === 'length' ? 0 : fakeNode()),
    set: () => true,
    apply: () => fakeNode()
  });
  const store = new Map([['sup_token', 't'], ['sup_user', JSON.stringify({ id: 'sup-1' })]]);
  const sandbox = {
    console: { ...console, warn: (...a) => warned.push(a) }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    Date, Math, JSON, Promise, Number, String, Array, Object, Error, RegExp, Map, Set, URL, URLSearchParams, FormData, Blob, Headers,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { pathname, href: '', origin: 'http://localhost', search: '', hash: '' },
    navigator: { userAgent: 'node-test', onLine: true, serviceWorker: { register: (url, opts) => { registered.push(url + (opts ? ' scope ' + opts.scope : '')); return failRegister ? Promise.reject(new Error('blocked')) : Promise.resolve(); } } },
    document: fakeNode(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    addEventListener() {},
    fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'js', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return { App: sandbox.App, registered, warned };
}

test('a module worker that fails to register is logged with its error (rule 9)', async () => {
  const sup = loadApp('/city/hk/supervisor-scan', { failRegister: true });
  sup.App.initModulePWA();
  await new Promise((r) => setImmediate(r));
  assert.ok(sup.warned.some((a) => a.some((x) => x instanceof Error && x.message === 'blocked')), 'the error object is logged');
});

test('a module page registers only its module worker; super admin pages keep /sw.js', () => {
  const sup = loadApp('/city/hk/supervisor-scan');
  sup.App.initModulePWA();
  assert.deepEqual(sup.registered, ['/city/hk/sw.js scope /city/hk/']);
  assert.deepEqual(loadApp('/superadmin-dashboard').registered, ['/sw.js']);
});

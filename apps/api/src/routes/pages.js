'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { prisma } = require('../lib/prisma');
const { perAddressLimit } = require('../middleware/rateLimits');

// Valid module codes (keep in sync with superadmin.js VALID_MODULES)
const VALID_MODULES = ['hk', 'ele', 'civil', 'asset', 'complaints', 'nursing'];

// Pages within a module scope
const MODULE_PAGES = [
  'admin-login', 'admin-dashboard', 'admin-analytics', 'admin-locations',
  'admin-workers', 'admin-supervisors', 'admin-cleaning', 'admin-tickets',
  'admin-audit-logs', 'admin-qr-print', 'admin-attendance', 'admin-ai',
  'admin-work-shifts', 'admin-nabh', 'admin-employee', 'admin-settings', 'admin-floor-check-ins', 'admin-vacant-rooms', 'admin-weekly-offs',
  'supervisor-login', 'supervisor-scan', 'supervisor-clean', 'supervisor-tickets',
  'supervisor-attendance', 'supervisor-my-day'
];

// Module metadata for dynamic manifests
const MODULE_META = {
  hk:         { name: 'Kodspot HK',          short: 'HK',          color: '#1a7f64', desc: 'Housekeeping management' },
  ele:        { name: 'Kodspot Electrical',   short: 'Electrical',  color: '#d97706', desc: 'Electrical maintenance' },
  civil:      { name: 'Kodspot Civil',        short: 'Civil',       color: '#6366f1', desc: 'Civil maintenance' },
  asset:      { name: 'Kodspot Assets',       short: 'Assets',      color: '#0891b2', desc: 'Asset management' },
  complaints: { name: 'Kodspot Complaints',   short: 'Complaints',  color: '#e11d48', desc: 'Complaint management' },
  nursing:    { name: 'Kodspot Nursing',      short: 'Nursing',     color: '#7c3aed', desc: 'Nursing housekeeping' }
};

// What the module worker pre-loads: the offline page, the shared files the supervisor's scan and
// cleaning screens load, at the ?v= numbers those pages ask for (read once at start; the list was
// typed by hand and months behind, bug U3), and two icons. Its cache is named after this list, so
// a new version of any of these files starts a new cache and the old one is deleted. Their
// scripts without a ?v= (the QR reader, the round picker) too: the kept screens need them (M9).
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const SW_PRELOAD = ['/offline.html', ...new Set(['supervisor-scan.html', 'supervisor-clean.html'].flatMap((page) =>
  [...fs.readFileSync(path.join(PUBLIC_DIR, page), 'utf8').matchAll(/(?:src|href)="(\/(?:js|css)\/[\w.-]+\.(?:js|css)(?:\?v=\d+)?)"/g)].map((m) => m[1]))),
'/favicon-32x32.png', '/android-chrome-192x192.png'];
const SW_TAG = crypto.createHash('sha256').update(SW_PRELOAD.join()).digest('hex').slice(0, 10);

// The module worker (/{org}/{mod}/sw.js). Comments live here, not in the code phones download
// (they fetch it again after page loads):
// - It deletes only its own module's older caches; the root /sw.js keeps its own (U3: each
//   deleted every cache but its own, so neither kept offline.html).
// - With no network a supervisor can still record a room opened online before (master audit M9).
//   The scan and cleaning screens are kept by their address (without the query) and pre-loaded
//   at install, so a new version of the worker starts with its own copies. The installed app's
//   icon opens SCOPE (module-home, not kept): with no network it goes to the kept Scan screen.
// - Only the look-ups those two screens make (LOOKUPS, asked by those two screens) are kept, in
//   "kodspot-answers" with the time they were kept and a hash of the sign-in that asked: used
//   only when the network fails (a slow answer is waited for: the room look-up is no-store on
//   purpose, and a 401/410 must reach the page), for 48 hours, and only for the same sign-in;
//   app.js also clears them when anyone signs in or out. Nothing else under /api is kept. The
//   floor check-in question is not kept: without network the form stays and the server decides
//   (supervisor-clean.html, checkInGate).
// - Pages and JS/CSS/images: network first; on failure, or when the network has not answered in
//   LIMIT_MS (a dead zone answers late or never) and a copy is kept, the kept copy, so a new
//   deploy is never blocked by a stale copy.
// - To switch it off on phones, serve a worker that deletes its caches and unregisters itself.
function moduleWorkerCode(mod, scope) {
  const meta = MODULE_META[mod] || MODULE_META.hk;
  return `// ${meta.name} — Module Service Worker (auto-generated)
const CACHE_NAME = 'kodspot-${mod}-${SW_TAG}';
const SCOPE = '${scope}';
const OFFLINE_URL = '/offline.html';
const SCREENS = [SCOPE + 'supervisor-scan', SCOPE + 'supervisor-clean'];
const LOOKUPS = new RegExp('^/api/(locations/qr/[^/]+|locations/[^/]+/schedule|shift-config|workers|attendance/present-workers|duty-roster/floor-workers|room-vacancies/room|auth/me)$');
const ANSWERS = 'kodspot-answers';
const ANSWER_MAX_MS = 48 * 60 * 60 * 1000;
const LIMIT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all([cache.addAll(${JSON.stringify(SW_PRELOAD)}), cache.addAll(SCREENS)])
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith('kodspot-${mod}-') && k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function networkFirst(event, key) {
  const net = fetch(event.request);
  event.waitUntil(net.then((res) => {
    if (!res.ok) return;
    const copy = res.clone();
    return caches.open(CACHE_NAME).then((c) => c.put(key, copy));
  }).catch((e) => console.warn('sw: nothing kept for', key, e)));
  const kept = () => caches.open(CACHE_NAME).then((c) => c.match(key))
    .catch((e) => console.warn('sw: kept copy unreadable', key, e));
  const late = new Promise((resolve) => setTimeout(resolve, LIMIT_MS)).then(kept);
  return Promise.race([net, late.then((r) => r || net)]).catch(() => kept());
}

function keptAnswer(event, key) {
  const who = crypto.subtle.digest('SHA-256', new TextEncoder().encode(event.request.headers.get('Authorization') || ''))
    .then((b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join(''));
  const net = fetch(event.request);
  event.waitUntil(net.then((res) => {
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return;
    const copy = res.clone();
    return who.then((w) => {
      const headers = new Headers(copy.headers);
      headers.set('X-Kept-At', String(Date.now()));
      headers.set('X-Kept-For', w);
      return caches.open(ANSWERS).then((c) => c.put(key, new Response(copy.body, { status: copy.status, statusText: copy.statusText, headers })));
    });
  }).catch((e) => console.warn('sw: nothing kept for', key, e)));
  return net.catch(() => Promise.all([caches.open(ANSWERS).then((c) => c.match(key)), who]).then(([r, w]) =>
    (r && r.headers.get('X-Kept-For') === w && Date.now() - Number(r.headers.get('X-Kept-At')) <= ANSWER_MAX_MS ? r : Response.error()))
    .catch((e) => { console.warn('sw: kept answer unreadable', key, e); return Response.error(); }));
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (!event.request.url.startsWith(self.location.origin)) return;
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) {
    if (!LOOKUPS.test(url.pathname) || !SCREENS.includes(new URL(event.request.referrer, self.location.href).pathname)) return;
    url.searchParams.delete('_t');
    event.respondWith(keptAnswer(event, url.href));
    return;
  }
  if (event.request.mode === 'navigate') {
    if (SCREENS.includes(url.pathname)) {
      event.respondWith(networkFirst(event, url.pathname).then((r) => r || caches.match(OFFLINE_URL)));
      return;
    }
    const home = url.pathname === SCOPE || url.pathname + '/' === SCOPE;
    event.respondWith(fetch(event.request).catch(() => (home ? Response.redirect(self.location.origin + SCREENS[0]) : caches.match(OFFLINE_URL))));
    return;
  }
  if (url.pathname.match(/\\.(css|js|png|ico|woff2?)$/)) {
    event.respondWith(networkFirst(event, event.request.url).then((r) => r || caches.match(event.request)));
  }
});`;
}

async function pageRoutes(fastify) {
  const sendPage = (file, opts) => (_req, reply) => {
    if (opts && opts.noStore) {
      // Use reply.raw.setHeader() (not reply.header()) so the header lands on the
      // raw Node.js response BEFORE @fastify/static's sendFile() calls
      // res.getHeader('cache-control'). The 'send' library only sets its own
      // Cache-Control when res.getHeader() returns falsy, so setting it here first
      // prevents the default 'public, max-age=0' from overwriting our no-store.
      reply.raw.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      reply.raw.setHeader('Pragma', 'no-cache');
      reply.raw.setHeader('Expires', '0');
      reply.raw.setHeader('Surrogate-Control', 'no-store');
    }
    return reply.sendFile(file);
  };

  // Every page request, also for a made-up hospital address, used to be a database look-up with
  // no limit (bug S16). One allowance per address for these routes (each page load also brings its
  // CSS, JS, icons and service worker through here), and each address's answer is kept a minute.
  fastify.addHook('onRequest', perAddressLimit(1200));
  const ORG_TTL_MS = 60000;
  const orgCache = new Map();

  // Helper: validate org slug exists and is active
  async function validateOrg(slug) {
    const hit = orgCache.get(slug);
    if (hit && Date.now() - hit.at < ORG_TTL_MS) return hit.org;
    const found = await prisma.organization.findUnique({
      where: { slug },
      select: { id: true, status: true, enabledModules: true }
    });
    const org = !found || found.status === 'DELETED' ? null : found;
    // shortcut: made-up addresses could grow the map, so it is emptied at 5,000 entries; an LRU if that ever matters.
    if (orgCache.size >= 5000) orgCache.clear();
    orgCache.set(slug, { org, at: Date.now() });
    return org;
  }

  // Guard: org slugs are lowercase alphanumeric with hyphens, never contain dots
  function isStaticFile(str) { return str.includes('.'); }

  // Known static asset directories in /public
  var STATIC_DIRS = new Set(['css', 'js']);

  // Rate limit config for page serves — exempt or very generous
  const pageRateLimit = { config: { rateLimit: false } };

  // ── Static pages ──
  fastify.get('/', pageRateLimit, sendPage('index.html'));
  fastify.get('/superadmin-login', pageRateLimit, sendPage('superadmin-login.html'));
  fastify.get('/superadmin-dashboard', pageRateLimit, sendPage('superadmin-dashboard.html'));
  fastify.get('/privacy', pageRateLimit, sendPage('privacy.html'));
  fastify.get('/terms', pageRateLimit, sendPage('terms.html'));

  // QR scan short URL
  fastify.get('/s/:code', pageRateLimit, sendPage('scan.html'));
  fastify.get('/scan/:code', pageRateLimit, sendPage('scan.html'));

  // Attendance QR short URL (separate from complaint QR)
  fastify.get('/a/:code', pageRateLimit, sendPage('attendance.html', { noStore: true }));

  // Public review page (token-based, no auth)
  fastify.get('/review/:token', pageRateLimit, sendPage('review.html'));

  // ── Org landing page: /{org} ──
  fastify.get('/:orgSlug', pageRateLimit, async (request, reply) => {
    const { orgSlug } = request.params;
    // Serve root-level static files (site.webmanifest, favicon.ico, robots.txt, etc.)
    if (isStaticFile(orgSlug)) return reply.sendFile(orgSlug);
    // Don't treat static dir names as org slugs
    if (STATIC_DIRS.has(orgSlug)) return reply.code(404).send({ error: 'Not found' });
    const org = await validateOrg(orgSlug);
    if (!org) return reply.code(404).send({ error: 'Organization not found' });
    return reply.sendFile('org-home.html');
  });

  // ── Module landing page: /{org}/{mod} ──
  fastify.get('/:orgSlug/:mod', pageRateLimit, async (request, reply) => {
    const { orgSlug, mod } = request.params;
    // Serve static asset files (e.g. /css/design-system.css, /js/app.js)
    if (STATIC_DIRS.has(orgSlug)) return reply.sendFile(orgSlug + '/' + mod);
    if (!VALID_MODULES.includes(mod)) return reply.callNotFound();
    const org = await validateOrg(orgSlug);
    if (!org) return reply.code(404).send({ error: 'Organization not found' });
    if (!(org.enabledModules || ['hk']).includes(mod)) {
      return reply.code(404).send({ error: 'Module not enabled for this organization' });
    }
    return reply.sendFile('module-home.html');
  });

  // ── Dynamic PWA manifest: /{org}/{mod}/manifest.json ──
  fastify.get('/:orgSlug/:mod/manifest.json', pageRateLimit, async (request, reply) => {
    const { orgSlug, mod } = request.params;
    if (!VALID_MODULES.includes(mod)) return reply.callNotFound();
    const org = await prisma.organization.findUnique({
      where: { slug: orgSlug },
      select: { name: true, status: true }
    });
    if (!org || org.status === 'DELETED') return reply.callNotFound();

    const meta = MODULE_META[mod] || MODULE_META.hk;
    const scope = `/${orgSlug}/${mod}/`;
    const manifest = {
      name: `${org.name} — ${meta.name}`,
      short_name: `${meta.short}`,
      description: meta.desc,
      start_url: scope,
      scope: scope,
      display: 'standalone',
      orientation: 'any',
      theme_color: meta.color,
      background_color: '#ffffff',
      categories: ['business', 'productivity'],
      lang: 'en-IN',
      icons: [
        { src: '/android-chrome-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/android-chrome-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }
      ]
    };
    reply.header('Content-Type', 'application/manifest+json');
    reply.header('Cache-Control', 'public, max-age=3600');
    return manifest;
  });

  // ── Module-scoped service worker: /{org}/{mod}/sw.js ──
  fastify.get('/:orgSlug/:mod/sw.js', pageRateLimit, async (request, reply) => {
    const { orgSlug, mod } = request.params;
    if (!VALID_MODULES.includes(mod)) return reply.callNotFound();
    const org = await validateOrg(orgSlug);
    if (!org) return reply.callNotFound();
    const scope = `/${orgSlug}/${mod}/`;
    const swCode = moduleWorkerCode(mod, scope);
    reply.header('Content-Type', 'application/javascript');
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    reply.header('Service-Worker-Allowed', scope);
    return swCode;
  });

  // ── Module-scoped pages: /{org}/{mod}/{page} ──
  for (const page of MODULE_PAGES) {
    fastify.get('/:orgSlug/:mod/' + page, pageRateLimit, async (request, reply) => {
      const { orgSlug, mod } = request.params;
      if (!VALID_MODULES.includes(mod)) return reply.callNotFound();
      const org = await validateOrg(orgSlug);
      if (!org) return reply.code(404).send({ error: 'Organization not found' });
      return reply.sendFile(`${page}.html`);
    });
  }

  // ── Backward compatibility: /{org}/{page} → redirect to /{org}/hk/{page} ──
  for (const page of MODULE_PAGES) {
    fastify.get('/:orgSlug/' + page, pageRateLimit, async (request, reply) => {
      const { orgSlug } = request.params;
      const org = await validateOrg(orgSlug);
      if (!org) return reply.code(404).send({ error: 'Organization not found' });
      // Default module is hk for backward compatibility
      return reply.redirect(301, `/${orgSlug}/hk/${page}`);
    });
  }

  // ── Org slug resolver API ──
  fastify.get('/api/org/:slug', {
    config: { rateLimit: { max: 200, timeWindow: 60000, keyGenerator: (req) => req.ip } }
  }, async (request, reply) => {
    const { slug } = request.params;
    const org = await prisma.organization.findUnique({
      where: { slug },
      select: { id: true, name: true, slug: true, type: true, status: true, logoUrl: true, enabledModules: true }
    });
    if (!org || org.status === 'DELETED') {
      return reply.code(404).send({ error: 'Organization not found' });
    }
    return org;
  });
}

module.exports = pageRoutes;

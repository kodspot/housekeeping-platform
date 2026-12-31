/* ========================================================================
   KODSPOT — Shared Application JavaScript
   Auth, API, Toast, Nav, Retry, Utilities
   Module-aware routing: /{org}/{module}/{page}
   ======================================================================== */
'use strict';
window.App = (function () {
  const API = '/api';
  const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;

  // ─── Valid Module Codes ───
  var VALID_MODULES = ['hk', 'ele', 'civil', 'asset', 'complaints', 'nursing'];

  // ─── Org & Module Routing ───
  var NON_ORG_PREFIXES = ['superadmin-login', 'superadmin-dashboard', 's', 'api', 'scan'];

  function getOrgSlug() {
    var parts = location.pathname.split('/').filter(Boolean);
    if (parts.length >= 2 && NON_ORG_PREFIXES.indexOf(parts[0]) === -1) {
      var candidate = parts[0];
      if (/^[a-z0-9][a-z0-9-]*$/.test(candidate)) return candidate;
    }
    var stored = _saOrg ? _saOrg.slug : localStorage.getItem('orgSlug');
    if (stored && /^[a-z0-9][a-z0-9-]*$/.test(stored)) return stored;
    return null;
  }

  function getModule() {
    // URL: /{org}/{module}/{page} — module is parts[1]
    var parts = location.pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      var mod = parts[1];
      if (VALID_MODULES.indexOf(mod) !== -1) return mod;
    }
    // Fallback to localStorage
    var stored = localStorage.getItem('activeModule');
    if (stored && VALID_MODULES.indexOf(stored) !== -1) return stored;
    return 'hk'; // default
  }

  // Legacy: orgPath still works but routes through module
  function orgPath(page) {
    var slug = getOrgSlug();
    var mod = getModule();
    return slug ? '/' + slug + '/' + mod + '/' + page : '/' + page;
  }

  // Explicit module path builder
  function modulePath(page, mod) {
    var slug = getOrgSlug();
    mod = mod || getModule();
    return slug ? '/' + slug + '/' + mod + '/' + page : '/' + page;
  }

  // ─── DOM Helpers ───
  function $(id) { return document.getElementById(id); }

  // HTML-escape, including double quotes: names end up inside attributes such as
  // onclick="…", where a bare " would end the attribute (bug S1).
  function esc(s) {
    if (!s) return '';
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML.replace(/"/g, '&quot;');
  }

  // Text for a JavaScript string inside an inline handler: onclick="f('" + esc(App.escJs(name)) + "')".
  // Escapes backslashes first, then quotes and line breaks (same as the attendance pages' escJs).
  function escJs(s) {
    return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"')
      .replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  }

  // Dates on screens are India time, whatever the device is set to (the hospitals are in India).
  var IST = 'Asia/Kolkata';

  function fmtDate(s) {
    if (!s) return '—';
    return new Date(s).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: IST });
  }

  function fmtDateShort(s) {
    if (!s) return '—';
    return new Date(s).toLocaleDateString(undefined, { timeZone: IST });
  }

  // When a record was made, short: "29 Dec, 4:16 am" (with the year when it is not this year).
  // Every place that shows a record's time uses this, so a time never stands without its date
  // (owner review 29 Dec 2026: "15:07" and "04:16" of different days looked alike).
  function fmtWhen(s) {
    if (!s) return '—';
    var d = new Date(s);
    var yearOf = function (x) { return x.toLocaleDateString('en-IN', { year: 'numeric', timeZone: IST }); };
    var parts = { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: IST };
    if (yearOf(d) !== yearOf(new Date())) parts.year = 'numeric';
    return d.toLocaleString('en-IN', parts);
  }

  function getImageUploadLimitBytes() {
    return MAX_IMAGE_UPLOAD_BYTES;
  }

  function getImageUploadLimitLabel() {
    return String(Math.round(MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024))) + 'MB';
  }

  // ─── Token Management ───
  // Three sign-ins can live in one browser, each in its own keys: the hospital admin (token/user),
  // the supervisor (sup_token/sup_user) and the super admin (sa_token/sa_user). The super admin
  // used to share token/user with the admin, so the last to sign in replaced the other in every
  // open tab (owner review 29 Dec 2026). A tab is the super admin's on the super admin pages and
  // after "Enter" on a hospital. Enter marks that tab only (sessionStorage saOrg), so two tabs can
  // be inside two hospitals, and a page left open never sends to a hospital entered elsewhere.
  var PAGE = location.pathname.split('/').filter(Boolean).pop() || '';
  var SUP_PAGE = PAGE.indexOf('supervisor-') === 0;
  var ADMIN_PAGE = PAGE.indexOf('admin-') === 0;
  var SA_PAGE = PAGE.indexOf('superadmin-') === 0;
  var _saOrg = null; // { id, name, logoUrl, slug }: the hospital this tab's super admin is inside

  function _json(v) { try { return JSON.parse(v || '{}') || {}; } catch (e) { return {}; } }

  try {
    // A super admin signed in before this version sits in the admin's keys, and the hospital it
    // entered in keys the whole browser shared: move both to their own place, once.
    if (_json(localStorage.getItem('user')).role === 'SUPER_ADMIN') {
      var oldOrgId = localStorage.getItem('selectedOrgId');
      var oldSlug = localStorage.getItem('orgSlug');
      localStorage.setItem('sa_user', localStorage.getItem('user'));
      if (localStorage.getItem('token')) localStorage.setItem('sa_token', localStorage.getItem('token'));
      localStorage.removeItem('user'); localStorage.removeItem('token');
      if (oldOrgId && oldSlug && location.pathname.indexOf('/' + oldSlug + '/') === 0) {
        _saOrg = { id: oldOrgId, name: localStorage.getItem('selectedOrgName') || '', logoUrl: localStorage.getItem('selectedOrgLogoUrl') || '', slug: oldSlug };
        sessionStorage.setItem('saOrg', JSON.stringify(_saOrg));
      }
    }
    ['selectedOrgId', 'selectedOrgName', 'selectedOrgLogoUrl'].forEach(function (k) { localStorage.removeItem(k); });
    if (SA_PAGE) sessionStorage.removeItem('saOrg'); // the super admin pages are outside every hospital
    else if (!SUP_PAGE) _saOrg = _saOrg || JSON.parse(sessionStorage.getItem('saOrg') || 'null'); // supervisor pages are never the super admin's
  } catch (e) { console.warn('sign-in storage not readable', e); }

  var SA_TAB = SA_PAGE || !!_saOrg;
  var TOKEN_KEY = SA_TAB ? 'sa_token' : 'token';
  var USER_KEY = SA_TAB ? 'sa_user' : 'user';

  // A page keeps the account it was opened with. When another account takes its place on this
  // device (another tab, the installed app), the page stops: nothing is sent, saved or shown under
  // the other name. Sign-in pages are exempt: they replace the account on purpose.
  var _opened = /-login$/.test(PAGE) ? {} : { admin: _json(localStorage.getItem(USER_KEY)), sup: _json(localStorage.getItem('sup_user')) };
  var _stopped = false;
  var _stopOverlay = null;

  function _otherAccount(kind) {
    var was = _opened[kind];
    if (!was || !was.id) return false;
    var now = _json(localStorage.getItem(kind === 'sup' ? 'sup_user' : USER_KEY));
    if (now.id === was.id) return false;
    _stopPage(kind, was, now);
    return true;
  }

  function _stopPage(kind, was, now) {
    if (_stopped) return;
    _stopped = true;
    // Signed out in another tab: the sign-in page, as an expired sign-in always did.
    if (!now.id) { location.href = kind === 'sup' ? orgPath('supervisor-login') : _adminLoginRedirect(); return; }
    var home = kind === 'sup' ? 'supervisor-scan' : 'admin-dashboard';
    // The new account's own hospital address: this page's address may be another hospital's.
    var go = SA_TAB && kind !== 'sup' ? '/superadmin-dashboard' : now.orgSlug ? '/' + now.orgSlug + '/' + getModule() + '/' + home : orgPath(home);
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay show';
    overlay.style.zIndex = '300';
    overlay.innerHTML =
      '<div class="modal" role="alertdialog" style="max-width:400px;text-align:center">' +
      '<h3 style="margin-bottom:.6rem">This page has stopped</h3>' +
      '<p style="margin-bottom:1.25rem;font-size:.95rem;line-height:1.5;color:var(--text)">It was opened as <b>' + esc(was.name || 'another account') + '</b>. ' +
      '<b>' + esc(now.name || 'Another account') + '</b> has signed in on this device since, so this page sends and saves nothing more.</p>' +
      '<div class="modal-actions" style="justify-content:center;border-top:none;padding-top:0">' +
      '<a class="btn btn-primary" href="' + esc(go) + '">Continue as ' + esc(now.name || 'the new account') + '</a></div></div>';
    document.body.appendChild(overlay);
    _stopOverlay = overlay;
  }

  // Another tab signed in or out (storage), or this page came back from the browser's page cache.
  function _recheckAccount() { if (SUP_PAGE) _otherAccount('sup'); else if (ADMIN_PAGE || SA_PAGE) _otherAccount('admin'); }
  window.addEventListener('storage', _recheckAccount);
  window.addEventListener('pageshow', function (e) {
    // Back from the page cache after it was sent to the sign-in page: judged afresh, so it says
    // why it has stopped (or goes to the sign-in page again) instead of standing there dead.
    if (e && e.persisted && !_stopOverlay) _stopped = false;
    _recheckAccount();
  });

  function getToken() { return _otherAccount('admin') ? null : localStorage.getItem(TOKEN_KEY); }
  function getSupToken() { return _otherAccount('sup') ? null : localStorage.getItem('sup_token'); }
  function getUser() { return _json(localStorage.getItem(USER_KEY)); }
  function getSupUser() { return _json(localStorage.getItem('sup_user')); }

  function adminHeaders(includeJson) {
    const h = { 'Authorization': 'Bearer ' + getToken() };
    if (includeJson !== false) h['Content-Type'] = 'application/json';
    if (_saOrg) h['X-Org-Id'] = _saOrg.id;
    return h;
  }

  function supHeaders() {
    return { 'Authorization': 'Bearer ' + getSupToken() };
  }

  // ─── API Fetch with Retry ───
  function _adminLoginRedirect() {
    return SA_TAB ? '/superadmin-login' : orgPath('admin-login');
  }

  var _rateLimitUntilTs = 0;
  var _rateLimitToastUntilTs = 0;

  function _readRetryAfterSeconds(res, retryData) {
    var retrySec = NaN;
    if (retryData && retryData.retryAfter != null) {
      retrySec = parseInt(retryData.retryAfter, 10);
    }
    if (!Number.isFinite(retrySec) || retrySec <= 0) {
      var h = res && res.headers ? res.headers.get('retry-after') : null;
      if (h != null) retrySec = parseInt(h, 10);
    }
    if (!Number.isFinite(retrySec) || retrySec <= 0) retrySec = 5;
    if (retrySec > 30) retrySec = 30;
    return retrySec;
  }

  function _registerRateLimit(retrySec) {
    var waitMs = Math.max(1000, Math.min((parseInt(retrySec, 10) || 5) * 1000, 30000));
    var now = Date.now();
    _rateLimitUntilTs = Math.max(_rateLimitUntilTs, now + waitMs);

    if (now >= _rateLimitToastUntilTs) {
      var displaySec = Math.ceil(waitMs / 1000);
      toast('Rate limit hit. Retrying in ' + displaySec + 's…', 'warning', Math.min(waitMs, 8000));
      _rateLimitToastUntilTs = now + 8000;
    }
    return waitMs;
  }

  async function _waitForRateLimitWindow() {
    var delayMs = _rateLimitUntilTs - Date.now();
    if (delayMs > 0) await _wait(delayMs);
  }

  async function apiFetch(path, opts) {
    try {
      if (_otherAccount('admin')) return null;
      opts = opts || {};
      // Only include Content-Type: application/json when there is an actual body.
      // Sending Content-Type: application/json with an empty body causes Fastify to
      // return FST_ERR_CTP_EMPTY_JSON_BODY (400) — which was silently breaking all
      // admin notification mutations (mark read, mark all, clear, delete).
      const hasBody = opts.body != null;
      const headers = { ...adminHeaders(hasBody && !(opts.body instanceof FormData)), ...(opts.headers || {}) };
      if (opts.body instanceof FormData) delete headers['Content-Type'];
      const fetchOpts = { ...opts, headers };
      return await _doFetch(path, fetchOpts, _adminLoginRedirect(), [TOKEN_KEY, USER_KEY]);
    } catch(e) { return null; }
  }

  async function supFetch(path, opts) {
    if (_otherAccount('sup')) return null;
    opts = opts || {};
    const headers = { ...supHeaders(), ...(opts.headers || {}) };
    if (opts.body instanceof FormData) delete headers['Content-Type'];
    else if (opts.body && typeof opts.body === 'string') headers['Content-Type'] = 'application/json';
    const fetchOpts = { ...opts, headers };
    return _doFetch(path, fetchOpts, orgPath('supervisor-login'), ['sup_token', 'sup_user']);
  }

  // signInKeys: the sign-in this request was sent with; a refused one ends only that sign-in.
  async function _doFetch(path, fetchOpts, loginRedirect, signInKeys) {
    var lastErr;
    var method = (fetchOpts.method || 'GET').toUpperCase();
    var isSafeMethod = method === 'GET' || method === 'HEAD';
    var maxAttempts = isSafeMethod ? 4 : 1;
    var maxRateLimitRetries = isSafeMethod ? 3 : 1;
    var rateLimitRetries = 0;
    var busyWaits = 0;
    for (var i = 0; i < maxAttempts; i++) {
      try {
        await _waitForRateLimitWindow();
        var res = await fetch(API + path, fetchOpts);
        // A login whose password the owner set must be changed first (M35): end it like a 401,
        // so the login page shows "choose your own password". Other 403s go to the page.
        var mustChange = res.status === 403 && ((await res.clone().json().catch(function (e) { console.warn('403 answer is not JSON', e); return null; })) || {}).code === 'PASSWORD_CHANGE_REQUIRED';
        if (res.status === 401 || mustChange) {
          signInKeys.forEach(function (k) { localStorage.removeItem(k); });
          location.href = loginRedirect;
          return null;
        }
        // Rate limited — respect server retry window and retry with light jitter.
        if (res.status === 429) {
          var retryData = null;
          try { retryData = await res.clone().json(); } catch(e) {}
          var retrySec = _readRetryAfterSeconds(res, retryData);
          var waitMs = _registerRateLimit(retrySec);
          if (rateLimitRetries < maxRateLimitRetries) {
            rateLimitRetries += 1;
            maxAttempts = Math.max(maxAttempts, i + 2);
            await _wait(waitMs + Math.floor(Math.random() * 350));
            continue;
          }
        }
        // 503 = temporary server-side problem (e.g. database busy). The session
        // is still valid: keep the token, retry safe requests with backoff.
        if (res.status === 503) {
          // Another big report of this hospital is running: wait for its turn (up to about 35 s).
          var busy = isSafeMethod && busyWaits < 11 && await res.clone().json().catch(function () { return null; }); // a 503 of the proxy is not JSON
          if (busy && busy.code === 'REPORT_BUSY') { busyWaits += 1; maxAttempts = Math.max(maxAttempts, i + 2); }
          if (isSafeMethod && i < maxAttempts - 1) {
            var ra = parseInt(res.headers.get('retry-after') || '', 10);
            var delay = Number.isFinite(ra) && ra >= 0 ? ra * 1000 : 1000 * (i + 1);
            await _wait(Math.min(delay, 10000) + Math.floor(Math.random() * 300));
            continue;
          }
          toast('Server is busy. Please try again in a moment.', 'error');
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (i < maxAttempts - 1) await _wait(1000 * (i + 1));
      }
    }
    toast('Network error. Please check your connection.', 'error');
    throw lastErr;
  }

  function _wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // JSON convenience — checks Content-Type before parsing
  // Returns null on any failure (network, auth redirect, bad JSON) so callers
  // can rely on a simple `if (!data)` guard without individual try/catch.
  async function apiFetchJson(path, opts) {
    try {
      var res = await apiFetch(path, opts);
      if (!res) return null;
      var ct = (res.headers.get('content-type') || '');
      if (!ct.includes('application/json')) return null;
      return await res.json();
    } catch(e) { return null; }
  }
  async function supFetchJson(path, opts) {
    try {
      var res = await supFetch(path, opts);
      if (!res) return null;
      var ct = (res.headers.get('content-type') || '');
      if (!ct.includes('application/json')) return null;
      return await res.json();
    } catch(e) { return null; }
  }

  // ─── Logout ───
  // Signing out ends one sign-in; the others on this device stay (owner review 29 Dec 2026).
  function _forget(keys) {
    keys.concat(['photoToken']).forEach(function(k) { localStorage.removeItem(k); });
  }

  function logout() {
    if (SA_TAB) return logoutSA(); // the super admin inside a hospital
    var slug = getOrgSlug();
    var mod = getModule();
    // Fire-and-forget audit call before clearing token. No JSON content type: the request has no
    // body, and the server refuses an empty JSON body (bug G2: logouts were never recorded).
    fetch(API + '/auth/logout', { method: 'POST', headers: adminHeaders(false) }).catch(function(e){ console.warn('logout not recorded', e); });
    // The hospital's address, name and logo also serve a supervisor signed in here: kept while one is.
    _forget(['token', 'user'].concat(localStorage.getItem('sup_token') ? [] : ['orgSlug', 'orgName', 'orgLogoUrl', 'activeModule']));
    location.href = slug ? '/' + slug + '/' + mod + '/admin-login' : '/admin-login';
  }

  function logoutSA() {
    fetch(API + '/auth/logout', { method: 'POST', headers: { 'Authorization': 'Bearer ' + localStorage.getItem('sa_token') } }).catch(function(e){ console.warn('logout not recorded', e); });
    _forget(['sa_token', 'sa_user']);
    try { sessionStorage.removeItem('saOrg'); } catch (e) { console.warn('tab mark not cleared', e); }
    location.href = '/superadmin-login';
  }

  async function logoutSup() {
    // Records waiting on this phone are sent only while the supervisor who made them is signed in
    // (outbox.js): try to send them, and ask before signing out (master audit M16).
    if (window.Outbox) {
      try {
        var me = (getSupUser() || {}).id;
        var mine = (await Outbox.all()).filter(function (i) { return i.supervisorId === me; }).length;
        if (mine) {
          Outbox.sendNow();
          var leave = await confirmDialog(mine + (mine === 1 ? ' record is' : ' records are') + ' not sent yet. They stay on this phone and are sent when you sign in again on this phone. Log out anyway?');
          if (!leave) return;
        }
      } catch (e) { console.warn('could not check records waiting on this phone', e); }
    }
    var slug = getOrgSlug();
    var mod = getModule();
    fetch(API + '/auth/logout', { method: 'POST', headers: supHeaders() }).catch(function(e){ console.warn('logout not recorded', e); });
    localStorage.removeItem('sup_token');
    localStorage.removeItem('sup_user');
    localStorage.removeItem('photoToken');
    location.href = slug ? '/' + slug + '/' + mod + '/supervisor-login' : '/supervisor-login';
  }

  // ─── Toast Notifications ───
  var toastWrap = null;

  function _ensureToast() {
    if (!toastWrap) {
      toastWrap = document.createElement('div');
      toastWrap.className = 'toast-wrap';
      document.body.appendChild(toastWrap);
    }
  }

  // A tap closes a message at once: it lay over the screen for its 4-5 seconds and could not be
  // closed (owner review 29 Dec 2026). onTap: what the tap opens besides (a new-ticket message
  // opens the bell list, where the ticket stays to be found later).
  function toast(msg, type, duration, onTap) {
    type = type || 'info';
    duration = duration || 4000;
    _ensureToast();
    var el = document.createElement('div');
    el.className = 'toast toast-' + type;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    var icons = { success: '✓', error: '✕', warning: '⚠', info: 'ℹ' };
    el.innerHTML = '<span>' + (icons[type] || '') + '</span><span class="toast-text">' + esc(msg) + '</span><span class="toast-close" aria-hidden="true">✕</span>';
    toastWrap.appendChild(el);
    var closing = false;
    function close() {
      if (closing) return false;
      closing = true;
      el.classList.add('removing');
      setTimeout(function () { el.remove(); }, 300);
      return true;
    }
    el.addEventListener('click', function () { if (close() && typeof onTap === 'function') onTap(); });
    setTimeout(close, duration);
  }

  // ─── Confirm Dialog ───
  function confirmDialog(msg) {
    return new Promise(function (resolve) {
      var overlay = document.createElement('div');
      overlay.className = 'modal-overlay show';
      overlay.style.zIndex = '150';
      overlay.innerHTML =
        '<div class="modal" style="max-width:380px;text-align:center;animation:modalSlideIn .25s ease">' +
        '<div style="font-size:2rem;margin-bottom:.75rem">⚠️</div>' +
        '<p style="margin-bottom:1.25rem;font-size:.95rem;line-height:1.5;color:var(--text);white-space:pre-line">' + esc(msg) + '</p>' +
        '<div class="modal-actions" style="justify-content:center;border-top:none;padding-top:0">' +
        '<button class="btn btn-outline" id="_cfmNo">Cancel</button>' +
        '<button class="btn btn-danger" id="_cfmYes">Confirm</button>' +
        '</div></div>';
      document.body.appendChild(overlay);
      overlay.querySelector('#_cfmYes').onclick = function () { overlay.remove(); resolve(true); };
      overlay.querySelector('#_cfmNo').onclick = function () { overlay.remove(); resolve(false); };
      overlay.addEventListener('click', function (e) { if (e.target === overlay) { overlay.remove(); resolve(false); } });
    });
  }

  function promptDialog(msg, placeholder) {
    return new Promise(function (resolve) {
      var overlay = document.createElement('div');
      overlay.className = 'modal-overlay show';
      overlay.style.zIndex = '150';
      overlay.innerHTML =
        '<div class="modal" style="max-width:380px;animation:modalSlideIn .25s ease">' +
        '<p style="margin-bottom:1rem;font-size:.95rem;line-height:1.5;color:var(--text);white-space:pre-line">' + esc(msg) + '</p>' +
        '<input type="text" id="_prmInput" class="form-control" placeholder="' + esc(placeholder || '') + '" style="margin-bottom:1rem;width:100%">' +
        '<div class="modal-actions" style="justify-content:center;border-top:none;padding-top:0">' +
        '<button class="btn btn-outline" id="_prmNo">Cancel</button>' +
        '<button class="btn btn-primary" id="_prmYes">OK</button>' +
        '</div></div>';
      document.body.appendChild(overlay);
      var inp = overlay.querySelector('#_prmInput');
      setTimeout(function () { inp.focus(); }, 100);
      overlay.querySelector('#_prmYes').onclick = function () { overlay.remove(); resolve(inp.value); };
      overlay.querySelector('#_prmNo').onclick = function () { overlay.remove(); resolve(null); };
      inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { overlay.remove(); resolve(inp.value); } });
      overlay.addEventListener('click', function (e) { if (e.target === overlay) { overlay.remove(); resolve(null); } });
    });
  }

  // ─── Org Branding in Topbar ───
  function _applyOrgBrand() {
    var orgName = _saOrg ? _saOrg.name : localStorage.getItem('orgName');
    if (!orgName) return;
    var orgLogo = _saOrg ? _saOrg.logoUrl : localStorage.getItem('orgLogoUrl');
    var brandEl = document.querySelector('.topbar-brand');
    if (!brandEl) return;

    brandEl.innerHTML = '';

    var wrap = document.createElement('span');
    wrap.style.display = 'inline-flex';
    wrap.style.alignItems = 'center';
    wrap.style.gap = '8px';
    wrap.style.minWidth = '0';

    if (orgLogo) {
      var logo = document.createElement('img');
      logo.src = imgUrl(orgLogo);
      logo.alt = orgName + ' logo';
      logo.style.width = '26px';
      logo.style.height = '26px';
      logo.style.borderRadius = '6px';
      logo.style.objectFit = 'cover';
      logo.style.flexShrink = '0';
      logo.style.background = 'rgba(255,255,255,.12)';
      logo.onerror = function() { this.style.display = 'none'; };
      wrap.appendChild(logo);
    }

    var label = document.createElement('span');
    label.textContent = orgName;
    label.style.whiteSpace = 'nowrap';
    label.style.overflow = 'hidden';
    label.style.textOverflow = 'ellipsis';
    wrap.appendChild(label);

    var powered = document.createElement('span');
    powered.className = 'topbar-powered';
    powered.textContent = ' · Kodspot';
    wrap.appendChild(powered);

    brandEl.appendChild(wrap);
    if (ADMIN_PAGE) _fitAdminNav(); // the name's width decides how much room the menu row has
  }

  // The hospital's current name and logo from an /auth/me answer (a changed logo shows without signing in again).
  // The super admin's tab keeps them for itself (its Enter mark), and only for the hospital it is
  // inside; the keys the hospital's own admin and supervisor read are theirs alone.
  function _keepOrgBrand(me) {
    if (!me || !me.org) return;
    if (_saOrg) {
      if (me.org.id !== _saOrg.id) return;
      if (me.org.name) _saOrg.name = me.org.name;
      _saOrg.logoUrl = me.org.logoUrl || '';
      try { sessionStorage.setItem('saOrg', JSON.stringify(_saOrg)); } catch (e) { console.warn('hospital name not remembered', e); }
    } else {
      if (me.org.name) localStorage.setItem('orgName', me.org.name);
      if (me.org.logoUrl) localStorage.setItem('orgLogoUrl', me.org.logoUrl);
      else localStorage.removeItem('orgLogoUrl');
    }
    _applyOrgBrand();
  }

  // ─── Admin Navigation ───
  var NAV_ITEMS = [
    { page: 'admin-dashboard', label: 'Dashboard' },
    { page: 'admin-analytics', label: 'Analytics' },
    { page: 'admin-locations', label: 'Locations' },
    { page: 'admin-workers', label: 'Workers' },
    { page: 'admin-supervisors', label: 'Supervisors' },
    { page: 'admin-cleaning', label: 'Cleaning' },
    { page: 'admin-tickets', label: 'Tickets' },
    { page: 'admin-attendance', label: 'Attendance' },
    { page: 'admin-work-shifts', label: 'Work Shifts' },
    { page: 'admin-audit-logs', label: 'Audit Logs' },
    { page: 'admin-settings', label: 'Settings' }
  ];

  var ADMIN_PAGE_ALIASES = {
    'admin-dashboard': 'admin-dashboard',
    'dashboard': 'admin-dashboard',
    'admin-analytics': 'admin-analytics',
    'analytics': 'admin-analytics',
    'admin-locations': 'admin-locations',
    'locations': 'admin-locations',
    'admin-workers': 'admin-workers',
    'workers': 'admin-workers',
    'admin-supervisors': 'admin-supervisors',
    'supervisors': 'admin-supervisors',
    'admin-cleaning': 'admin-cleaning',
    'cleaning': 'admin-cleaning',
    'admin-tickets': 'admin-tickets',
    'tickets': 'admin-tickets',
    'admin-attendance': 'admin-attendance',
    'attendance': 'admin-attendance',
    'admin-work-shifts': 'admin-work-shifts',
    'work-shifts': 'admin-work-shifts',
    'admin-audit-logs': 'admin-audit-logs',
    'audit-logs': 'admin-audit-logs',
    'audit': 'admin-audit-logs',
    'admin-ai': 'admin-ai',
    'ai': 'admin-ai',
    'admin-nabh': 'admin-nabh',
    'nabh': 'admin-nabh',
    'admin-settings': 'admin-settings',
    'settings': 'admin-settings'
  };

  function _normalizeAdminPage(page) {
    if (!page) return '';
    var key = String(page).toLowerCase().trim();
    return ADMIN_PAGE_ALIASES[key] || '';
  }

  function _resolveAdminActivePage(activePage) {
    var parts = location.pathname.split('/').filter(Boolean);
    var fromPath = parts.length ? _normalizeAdminPage(parts[parts.length - 1]) : '';
    if (fromPath) return fromPath;
    return _normalizeAdminPage(activePage);
  }

  // The menu is drawn at once from what this hospital had on the last page. "AI Assistant" and
  // "NABH" used to be added a moment later (when the server had answered) and the Attendance link
  // removed as late, so the links moved on every page (owner review 29 Dec 2026). The server is
  // still asked on every page; the menu is drawn again only when an answer differs.
  function _navMemoryKey() { return 'navExtras:' + (getOrgSlug() || ''); }
  var _navKept = null; // this page's copy: a browser that cannot store still follows the server's answer
  function _navMemory() { return _navKept || (_navKept = _json(localStorage.getItem(_navMemoryKey()))); }
  function _rememberNav(key, on) {
    var m = _navMemory();
    if (m[key] === on) return false;
    m[key] = on;
    try { localStorage.setItem(_navMemoryKey(), JSON.stringify(m)); } catch (e) { console.warn('menu not remembered', e); }
    return true;
  }

  // Order: ... Work Shifts, AI Assistant, NABH, Audit Logs, Settings.
  function _drawAdminNav(activePage) {
    var navEl = $('topbar-nav');
    if (!navEl) return;
    var m = _navMemory();
    var html = '';
    var link = function (page, label) { html += '<a href="' + orgPath(page) + '"' + (page === activePage ? ' class="active"' : '') + '>' + label + '</a>'; };
    for (var i = 0; i < NAV_ITEMS.length; i++) {
      var n = NAV_ITEMS[i];
      if (n.page === 'admin-attendance' && m.attendanceOff) continue;
      if (n.page === 'admin-audit-logs') {
        if (m.ai) link('admin-ai', 'AI Assistant');
        if (m.nabh) link('admin-nabh', 'NABH');
      }
      link(n.page, n.label);
    }
    navEl.innerHTML = html;
    _fitAdminNav();
  }

  // The row is measured, not assumed: the text is drawn in each computer's own font, and a
  // hospital's name can be long. The roomy row first, then two tighter ones, then the menu
  // button (design-system.css .nav-tight, .nav-tighter, .nav-menu). Small screens always have
  // the menu button (the stylesheet's own rule): there is nothing to fit there.
  var NAV_STEPS = ['nav-tight', 'nav-tighter', 'nav-menu'];
  function _fitAdminNav() {
    var bar = document.querySelector('.topbar');
    var nav = $('topbar-nav');
    if (!window.getComputedStyle || !bar || !nav || !nav.lastElementChild) return;
    var right = bar.querySelector('.topbar-right');
    var use = function (step) {
      NAV_STEPS.forEach(function (c) { bar.classList.remove(c); });
      if (step) bar.classList.add(step);
    };
    use('');
    for (var i = 0; i < NAV_STEPS.length; i++) {
      if (getComputedStyle(nav).flexDirection !== 'row') return;
      var end = nav.lastElementChild.getBoundingClientRect().right;
      if (nav.scrollWidth <= nav.clientWidth + 1 && (!right || end <= right.getBoundingClientRect().left - 8)) return;
      use(NAV_STEPS[i]);
    }
  }
  var _fitTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(_fitTimer);
    _fitTimer = setTimeout(_fitAdminNav, 120);
  });

  // Asks the server whether the hospital has a module; no answer keeps the menu as drawn.
  function _checkNavModule(path, key, activePage) {
    apiFetch(path).then(function (res) {
      return res && res.ok ? res.json() : null;
    }).then(function (data) {
      if (data && _rememberNav(key, !!data.enabled)) _drawAdminNav(activePage);
    }).catch(function (e) { console.warn('menu check failed: ' + path, e); });
  }

  function initAdmin(activePage) {
    if (!getToken()) {
      // No hospital admin is signed in here. A super admin picks the hospital on its dashboard: Enter marks the tab.
      location.href = !SA_TAB && localStorage.getItem('sa_token') ? '/superadmin-dashboard' : _adminLoginRedirect();
      return false;
    }
    var user = getUser();

    // Store active module from URL
    var mod = getModule();
    localStorage.setItem('activeModule', mod);

    // Init module PWA (manifest + SW)
    initModulePWA();

    // Show org name in topbar
    _applyOrgBrand();

    // Refresh org branding (name/logo) from authoritative org profile.
    apiFetch('/auth/me').then(function (res) {
      // Not an answer the phone kept from earlier (module worker, X-Kept-At): its hospital address may be old.
      if (!res || !res.ok || res.headers.get('X-Kept-At')) return null;
      return res.json();
    }).then(function (me) {
      // On another hospital's address this account's own hospital would show under that address (P8):
      // go to its own.
      var here = location.pathname.split('/').filter(Boolean);
      if (me && me.org && me.org.slug && here.length >= 2 && here[0] === getOrgSlug() && here[0] !== me.org.slug) {
        location.replace('/' + [me.org.slug].concat(here.slice(1)).join('/') + location.search);
        return;
      }
      _keepOrgBrand(me);
    }).catch(function (e) { console.warn('hospital name and logo not refreshed', e); });

    var resolvedActivePage = _resolveAdminActivePage(activePage);

    // Build nav: complete at once, from what the hospital had on the last page
    _drawAdminNav(resolvedActivePage);
    // The admin header's width rules (design-system.css) apply to this top bar only.
    var bar = document.querySelector('.topbar');
    if (bar) bar.classList.add('topbar-admin');

    // Build user menu
    _buildUserMenu(user, 'admin');
    _fitAdminNav(); // the profile is in place: the row's room is known

    // SA Banner
    if (_saOrg) {
      var banner = $('sa-banner');
      if (banner) {
        var orgName = _saOrg.name || 'Org';
        banner.innerHTML = '<span>Viewing as Super Admin: <b>' + esc(orgName) + '</b></span><a href="/superadmin-dashboard">\u2190 Back to Super Admin</a>';
        banner.style.display = 'flex';
      }
    }

    // Mobile nav toggle
    _setupMobileNav();

    // What the menu remembered is checked against the server (the owner may have switched a
    // module): AI Assistant, NABH (default ON for new orgs), and no Attendance link when attendance is off.
    _checkNavModule('/ai/status', 'ai', resolvedActivePage);
    _checkNavModule('/nabh/status', 'nabh', resolvedActivePage);
    getAttendanceMode().then(function(mode) {
      if (_rememberNav('attendanceOff', mode === 'off')) _drawAdminNav(resolvedActivePage);
    }).catch(function(e) { console.warn('menu check failed: attendance mode', e); });

    return true;
  }

  // The hospital of this phone's supervisor sign-in when the address is another hospital's (one
  // phone used for two hospitals): its pages would show the kept hospital's data under this address.
  function supOrgElsewhere() {
    if (!getSupToken()) return null;
    var u = getSupUser();
    var mine = u.orgSlug || localStorage.getItem('orgSlug'); // older sign-ins keep only orgSlug
    var here = getOrgSlug();
    if (!mine || !here || mine === here) return null;
    return { slug: mine, name: u.orgName || mine };
  }

  function initSupervisor() {
    // Signed in to another hospital: this hospital's sign-in page says so (supervisor-phone-02).
    if (!getSupToken() || supOrgElsewhere()) { location.href = orgPath('supervisor-login'); return false; }
    var user = getSupUser();

    // Store active module from URL
    var mod = getModule();
    localStorage.setItem('activeModule', mod);

    // Init module PWA (manifest + SW)
    initModulePWA();

    _applyOrgBrand();
    // Asks /auth/me only when the photo token is missing or nearly used up; its answer also
    // brings the hospital's current name and logo (no request of its own).
    _photoToken(getSupToken());

    // Rewrite supervisor nav links to module-scoped paths
    var svNav = $('sv-nav');
    if (svNav) {
      var links = svNav.querySelectorAll('a[href]');
      for (var i = 0; i < links.length; i++) {
        var page = links[i].getAttribute('href').replace(/^\//, '');
        if (page) links[i].href = orgPath(page);
      }
    }
    // Also fix standalone links like "Scan Next Location"
    var scanNext = $('scanNextLink');
    if (scanNext) scanNext.href = orgPath('supervisor-scan');

    _buildUserMenu(user, 'supervisor');
    _initDrawerNav(user);
    return true;
  }

  // ─── Mobile Drawer Navigation for Supervisor ───
  function _initDrawerNav(user) {
    // Only create drawer elements if not already present
    if ($('svDrawer')) return;

    var name = user.name || 'User';
    var roleLabel = 'Supervisor';

    // Determine current page for active state
    var path = window.location.pathname;
    var isScan = path.indexOf('supervisor-scan') !== -1;
    var isTickets = path.indexOf('supervisor-tickets') !== -1;
    var isAttendance = path.indexOf('supervisor-attendance') !== -1;
    var isClean = path.indexOf('supervisor-clean') !== -1;
    var isMyDay = path.indexOf('supervisor-my-day') !== -1;

    // Mark body class for scan page (controls FAB visibility)
    if (isScan) document.body.classList.add('page-scan');

    // Get saved theme preference
    var savedTheme = localStorage.getItem('ks-theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
    var isDark = savedTheme === 'dark';

    // Create hamburger button in topbar
    var topLeft = document.querySelector('.topbar-left');
    if (topLeft) {
      var hamburger = document.createElement('button');
      hamburger.className = 'sv-hamburger';
      hamburger.id = 'svHamburger';
      hamburger.setAttribute('aria-label', 'Menu');
      hamburger.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>';
      topLeft.insertBefore(hamburger, topLeft.firstChild);
    }

    // Create backdrop
    var backdrop = document.createElement('div');
    backdrop.className = 'sv-drawer-backdrop';
    backdrop.id = 'svDrawerBackdrop';
    document.body.appendChild(backdrop);

    // Create drawer
    var drawer = document.createElement('div');
    drawer.className = 'sv-drawer';
    drawer.id = 'svDrawer';
    drawer.innerHTML =
      '<div class="sv-drawer-header">' +
        '<span class="sv-drawer-brand">🏥 Kodspot</span>' +
        '<button class="sv-drawer-close" id="svDrawerClose" aria-label="Close menu">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>' +
        '</button>' +
      '</div>' +
      '<div class="sv-drawer-user">' +
        '<div class="sv-drawer-user-name">' + esc(name) + '</div>' +
        '<div class="sv-drawer-user-role">' + esc(roleLabel) + '</div>' +
      '</div>' +
      '<div class="sv-drawer-nav">' +
        '<div class="sv-drawer-section">Navigation</div>' +
        '<a href="' + orgPath('supervisor-scan') + '" class="sv-drawer-link' + (isScan ? ' active' : '') + '">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7V5a2 2 0 012-2h2"/><path d="M17 3h2a2 2 0 012 2v2"/><path d="M21 17v2a2 2 0 01-2 2h-2"/><path d="M7 21H5a2 2 0 01-2-2v-2"/><rect x="7" y="7" width="10" height="10" rx="1"/></svg>' +
          'Scan QR</a>' +
        '<a href="' + orgPath('supervisor-my-day') + '" class="sv-drawer-link' + (isMyDay ? ' active' : '') + '">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/></svg>' +
          'My Work</a>' +
        '<a href="' + orgPath('supervisor-tickets') + '" class="sv-drawer-link' + (isTickets ? ' active' : '') + '">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 14l2 2 4-4"/></svg>' +
          'Tickets</a>' +
        '<a href="' + orgPath('supervisor-attendance') + '" class="sv-drawer-link' + (isAttendance ? ' active' : '') + '">' +
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 00-4-4H5a4 4 0 00-4-4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>' +
          'Attendance</a>' +
        (isClean ? '<a href="#" class="sv-drawer-link active"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3h18v18H3z"/><path d="M12 8v8"/><path d="M8 12h8"/></svg>Submit Cleaning</a>' : '') +
        '<div class="sv-drawer-divider"></div>' +
        '<div class="sv-drawer-section">Settings</div>' +
        '<div class="sv-theme-toggle">' +
          '<span class="sv-theme-label">' +
            '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>' +
            'Dark Mode</span>' +
          '<button class="sv-theme-switch' + (isDark ? ' active' : '') + '" id="svThemeSwitch"></button>' +
        '</div>' +
      '</div>' +
      '<div class="sv-drawer-footer">' +
        '<button class="sv-drawer-logout" id="svDrawerLogout">' +
          '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>' +
          'Logout</button>' +
      '</div>';
    document.body.appendChild(drawer);

    // Hide attendance link if attendance mode is off
    getAttendanceMode().then(function(mode) {
      if (mode === 'off') {
        var attLink = drawer.querySelector('a[href*="supervisor-attendance"]');
        if (attLink) attLink.style.display = 'none';
      }
    }).catch(function() {});

    // Create Scan FAB (shown on tickets page on mobile — not on scan/attendance/clean)
    if (isTickets) {
      var fab = document.createElement('a');
      fab.className = 'sv-scan-fab';
      fab.href = orgPath('supervisor-scan');
      fab.setAttribute('aria-label', 'Scan QR');
      fab.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7V5a2 2 0 012-2h2"/><path d="M17 3h2a2 2 0 012 2v2"/><path d="M21 17v2a2 2 0 01-2 2h-2"/><path d="M7 21H5a2 2 0 01-2-2v-2"/><rect x="7" y="7" width="10" height="10" rx="1"/></svg>';
      document.body.appendChild(fab);
    }

    // Event handlers
    var openDrawer = function() { drawer.classList.add('open'); backdrop.classList.add('open'); };
    var closeDrawer = function() { drawer.classList.remove('open'); backdrop.classList.remove('open'); };

    if ($('svHamburger')) $('svHamburger').addEventListener('click', openDrawer);
    $('svDrawerClose').addEventListener('click', closeDrawer);
    backdrop.addEventListener('click', closeDrawer);

    // Theme toggle
    $('svThemeSwitch').addEventListener('click', function() {
      var current = document.documentElement.getAttribute('data-theme');
      var next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('ks-theme', next);
      this.classList.toggle('active', next === 'dark');
      // Update meta theme color
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.content = next === 'dark' ? '#1e293b' : '#0F766E';
    });

    // Logout
    $('svDrawerLogout').addEventListener('click', function() { logoutSup(); });

    // Close drawer on Escape
    document.addEventListener('keydown', function(e) { if (e.key === 'Escape') closeDrawer(); });

    // Close drawer on swipe left
    var startX = 0;
    drawer.addEventListener('touchstart', function(e) { startX = e.touches[0].clientX; }, { passive: true });
    drawer.addEventListener('touchend', function(e) {
      var dx = e.changedTouches[0].clientX - startX;
      if (dx < -60) closeDrawer();
    }, { passive: true });
  }

  function _buildUserMenu(user, role) {
    var topRight = document.querySelector('.topbar-right');
    if (!topRight) return;
    var nameEl = $('userName');
    var logoutBtn = topRight.querySelector('.btn-ghost, [onclick*="logout"]');

    // Get initials (first letter of first & last name)
    var name = user.name || 'User';
    var parts = name.trim().split(/\s+/);
    var initials = parts.length > 1 ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase() : parts[0].substring(0, 2).toUpperCase();

    var roleLabel = user.role === 'SUPER_ADMIN' ? 'Super Admin' : role === 'supervisor' ? 'Supervisor' : 'Admin';

    // Build user menu wrap
    var wrap = document.createElement('div');
    wrap.className = 'user-menu-wrap';
    wrap.innerHTML =
      '<button class="user-menu-trigger" id="userMenuTrigger">' +
        '<span class="user-avatar">' + esc(initials) + '</span>' +
        '<span class="user-menu-name">' + esc(name) + '</span>' +
        '<svg class="user-menu-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>' +
      '</button>' +
      '<div class="user-menu-dropdown" id="userMenuDropdown">' +
        '<div class="user-menu-header">' +
          '<div class="user-menu-fullname">' + esc(name) + '</div>' +
          '<div class="user-menu-role">' + esc(roleLabel) + '</div>' +
        '</div>' +
        '<div class="user-menu-divider"></div>' +
        '<button class="user-menu-item" id="userMenuProfile">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>' +
          'Profile' +
        '</button>' +
        '<div class="user-menu-divider"></div>' +
        '<button class="user-menu-item user-menu-logout" id="userMenuLogout">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>' +
          'Logout' +
        '</button>' +
      '</div>';

    // Replace old elements
    if (nameEl) nameEl.remove();
    if (logoutBtn) logoutBtn.remove();

    // Insert before notification bell (if present) or at the end
    var bellWrap = topRight.querySelector('.notif-bell-wrap');
    if (bellWrap) {
      topRight.insertBefore(wrap, bellWrap);
    } else {
      topRight.appendChild(wrap);
    }

    // Toggle dropdown
    var trigger = wrap.querySelector('#userMenuTrigger');
    var dropdown = wrap.querySelector('#userMenuDropdown');
    trigger.addEventListener('click', function(e) {
      e.stopPropagation();
      dropdown.classList.toggle('open');
    });

    // Close on outside click
    document.addEventListener('click', function(e) {
      if (!e.target.closest('.user-menu-wrap')) {
        dropdown.classList.remove('open');
      }
    });

    // Profile
    var profileEl = wrap.querySelector('#userMenuProfile');
    profileEl.addEventListener('click', function() {
      dropdown.classList.remove('open');
      _openProfileModal(role);
    });

    // Logout
    var logoutEl = wrap.querySelector('#userMenuLogout');
    logoutEl.addEventListener('click', function() {
      if (role === 'supervisor') { logoutSup(); }
      else if (role === 'superadmin') { logoutSA(); }
      else { logout(); }
    });
  }

  // ─── Profile Modal ───
  function _openProfileModal(role) {
    // Determine fetcher and token
    var fetcher = role === 'supervisor' ? supFetch : apiFetch;
    _showProfileLoading();
    fetcher('/auth/me').then(function(res) {
      if (!res || !res.ok) { _showProfileError(); return; }
      return res.json();
    }).then(function(data) {
      if (!data) return;
      _renderProfileModal(data, role);
    }).catch(function() {
      _showProfileError();
    });
  }

  function _showProfileLoading() {
    _ensureProfileModal();
    $('profileContent').innerHTML =
      '<div style="text-align:center;padding:2rem;color:var(--text-muted)">' +
        '<div class="skeleton skeleton-text" style="width:60%;margin:0 auto .5rem"></div>' +
        '<div class="skeleton skeleton-text" style="width:80%;margin:0 auto .5rem"></div>' +
        '<div class="skeleton skeleton-text" style="width:40%;margin:0 auto"></div>' +
      '</div>';
    openModal('profileModal');
  }

  function _showProfileError() {
    $('profileContent').innerHTML =
      '<div style="text-align:center;padding:2rem;color:var(--danger)">Failed to load profile</div>';
  }

  function _ensureProfileModal() {
    if ($('profileModal')) return;
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'profileModal';
    overlay.innerHTML =
      '<div class="modal" style="max-width:440px">' +
        '<div id="profileContent"></div>' +
      '</div>';
    document.body.appendChild(overlay);
  }

  function _renderProfileModal(data, role) {
    var name = data.name || 'User';
    var parts = name.trim().split(/\s+/);
    var initials = parts.length > 1 ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase() : parts[0].substring(0, 2).toUpperCase();
    var roleLabel = data.role === 'SUPER_ADMIN' ? 'Super Admin' : data.role === 'SUPERVISOR' ? 'Supervisor' : 'Admin';
    var since = data.createdAt ? new Date(data.createdAt).toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' }) : '—';

    var html =
      '<div class="profile-card">' +
        '<div class="profile-header">' +
          '<div class="profile-avatar">' + esc(initials) + '</div>' +
          '<div class="profile-name">' + esc(name) + '</div>' +
          '<div class="profile-role-badge">' + esc(roleLabel) + '</div>' +
        '</div>' +
        '<div class="profile-details">' +
          _profileRow('Email', data.email, 'M4 4h16c1.1 0 2 .9 2 2v12a2 2 0 01-2 2H4a2 2 0 01-2-2V6c0-1.1.9-2 2-2Z|m0 2 8 5 8-5') +
          _profileRow('Phone', data.phone || '—', 'M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6A19.79 19.79 0 012.12 4.18 2 2 0 014.11 2h3a2 2 0 012 1.72c.13.81.36 1.6.68 2.35a2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45c.75.32 1.54.55 2.35.68A2 2 0 0122 16.92Z') +
          (data.org ? _profileRow('Organization', data.org.name, 'M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z|M9 22V12h6v10') : '') +
          _profileRow('Member Since', since, 'M8 2v4|M16 2v4|M3 10h18|M21 8v13a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h14a2 2 0 012 2z') +
        '</div>' +
        '<div class="profile-footer">' +
          '<button class="btn btn-outline btn-sm" onclick="App.closeModal(\'profileModal\')" style="width:100%">Close</button>' +
        '</div>' +
      '</div>';

    $('profileContent').innerHTML = html;
  }

  function _profileRow(label, value, iconPaths) {
    var pathParts = iconPaths.split('|');
    var svgPaths = pathParts.map(function(p) { return '<path d="' + p + '"/>'; }).join('');
    return '<div class="profile-row">' +
        '<div class="profile-row-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' + svgPaths + '</svg></div>' +
        '<div class="profile-row-body">' +
          '<div class="profile-row-label">' + esc(label) + '</div>' +
          '<div class="profile-row-value">' + esc(value || '—') + '</div>' +
        '</div>' +
      '</div>';
  }

  function _setupMobileNav() {
    var toggle = $('nav-toggle');
    var navEl = $('topbar-nav');
    if (!toggle || !navEl) return;
    toggle.addEventListener('click', function (e) {
      e.stopPropagation();
      navEl.classList.toggle('open');
    });
    document.addEventListener('click', function (e) {
      if (!e.target.closest('.topbar')) navEl.classList.remove('open');
    });
  }

  // ─── Loading Skeletons ───
  function showSkeleton(el, count) {
    if (typeof el === 'string') el = $(el);
    if (!el) return;
    count = count || 3;
    var html = '';
    for (var i = 0; i < count; i++) {
      var w = 60 + Math.floor(Math.random() * 40);
      html += '<div class="skeleton skeleton-text" style="width:' + w + '%"></div>';
    }
    el.innerHTML = html;
  }

  function showSkeletonCards(el, count) {
    if (typeof el === 'string') el = $(el);
    if (!el) return;
    count = count || 4;
    var html = '';
    for (var i = 0; i < count; i++) {
      html += '<div class="skeleton skeleton-card"></div>';
    }
    el.innerHTML = html;
  }

  function showSkeletonRows(el, count) {
    if (typeof el === 'string') el = $(el);
    if (!el) return;
    count = count || 5;
    var html = '';
    for (var i = 0; i < count; i++) {
      html += '<div class="skeleton skeleton-row"></div>';
    }
    el.innerHTML = html;
  }

  // ─── Retry Queue (for offline form submissions) ───
  var retryQueue = [];

  function enqueueRetry(fn) {
    retryQueue.push(fn);
    toast('Saved for retry when back online', 'warning');
    if (navigator.onLine) _processQueue();
  }

  function _processQueue() {
    if (retryQueue.length === 0) return;
    var fn = retryQueue[0];
    Promise.resolve().then(function () { return fn(); }).then(function (result) {
      retryQueue.shift();
      if (!(result && result.skipSuccessToast)) {
        toast('Queued submission completed', 'success');
      }
      _processQueue();
    }).catch(function () { /* will retry on next online event */ });
  }

  // Online/offline events
  window.addEventListener('online', function () {
    toast('Back online', 'success');
    _processQueue();
  });
  window.addEventListener('offline', function () {
    // Only cleaning records, floor check-ins and room marks are kept on the phone (js/outbox.js);
    // the old "Submissions will be queued" made people leave screens whose work was then lost.
    toast('You are offline. Cleaning records you save are kept on this phone and sent later; other screens need the network.', 'warning', 6000);
  });

  // ─── Error Helpers ───
  function showError(id, msg, details) {
    var el = $(id);
    if (!el) return;
    if (details && details.length) {
      el.innerHTML = details.map(function(d) { return esc(d); }).join('<br>');
    } else {
      el.textContent = msg;
    }
    el.classList.add('show');
    el.style.display = 'block';
  }

  function hideError(id) {
    var el = $(id);
    if (!el) return;
    el.classList.remove('show');
    el.style.display = 'none';
  }

  // ─── Modal Helpers ───
  function openModal(id) {
    var el = $(id);
    if (!el) return;
    el.classList.add('show');
    document.body.style.overflow = 'hidden';
    // Close on backdrop click
    el._backdropHandler = function (e) { if (e.target === el) closeModal(id); };
    el.addEventListener('click', el._backdropHandler);
    // Close on Escape
    el._escHandler = function (e) { if (e.key === 'Escape') closeModal(id); };
    document.addEventListener('keydown', el._escHandler);
  }
  function closeModal(id) {
    var el = $(id);
    if (!el) return;
    el.classList.remove('show');
    document.body.style.overflow = '';
    if (el._backdropHandler) { el.removeEventListener('click', el._backdropHandler); el._backdropHandler = null; }
    if (el._escHandler) { document.removeEventListener('keydown', el._escHandler); el._escHandler = null; }
  }

  // ─── Image URL with auth token ───
  // Photos carry a photo token (M32): it opens only this hospital's photos, for a few hours, so a
  // copied photo address does not hand over the sign-in. It comes with the sign-in answer, and
  // from /auth/me when missing or nearly used up. Without one, the sign-in itself, as before.
  var PHOTO_KEY = 'photoToken';
  var _photoAsked = false;

  // login: the sign-in token the photo token belongs to; answer: { photoToken, photoTokenExpiresIn }.
  function keepPhotoToken(login, answer) {
    if (!login || !answer || !answer.photoToken) return;
    try {
      localStorage.setItem(PHOTO_KEY, JSON.stringify({ t: answer.photoToken, of: login.slice(-16), until: Date.now() + answer.photoTokenExpiresIn * 1000 }));
    } catch (e) { console.warn('photo token not kept', e); }
  }

  function _photoToken(login) {
    var kept = null;
    try { kept = JSON.parse(localStorage.getItem(PHOTO_KEY) || 'null'); } catch (e) { console.warn('photo token unreadable', e); }
    var mine = kept && kept.of === login.slice(-16) && kept.until > Date.now() ? kept : null;
    if ((!mine || mine.until - Date.now() < 3600000) && !_photoAsked) {
      _photoAsked = true; // once per page
      fetch(API + '/auth/me', { headers: { 'Authorization': 'Bearer ' + login } })
        // Not an answer the phone kept from earlier (module worker, X-Kept-At): its token may be over.
        .then(function (r) { return r.ok && !r.headers.get('X-Kept-At') ? r.json() : null; })
        .then(function (me) { keepPhotoToken(login, me); _keepOrgBrand(me); })
        .catch(function (e) { console.warn('photo token not fetched', e); });
    }
    return mine ? mine.t : null;
  }

  function imgUrl(src) {
    if (!src) return '';
    // The page's own sign-in first: with an admin and a supervisor on one device, each page showed
    // photos with the admin's (Q12).
    var t = SUP_PAGE ? (getSupToken() || getToken()) : (getToken() || getSupToken());
    if (!t || !src.startsWith('/images/')) return src;
    // Image proxy lives at /api/images/* but stored URLs omit /api prefix
    return '/api' + src + (src.includes('?') ? '&' : '?') + 'token=' + (_photoToken(t) || t);
  }

  // ─── Shared Audio Context (unlocked on first gesture for mobile) ───
  var _audioCtx = null;
  var _audioUnlocked = false;

  function _ensureAudioCtx() {
    if (!_audioCtx) {
      try { _audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch(e) { return null; }
    }
    return _audioCtx;
  }

  function _unlockAudio() {
    if (_audioUnlocked) return;
    var ctx = _ensureAudioCtx();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(function(){});
    }
    _audioUnlocked = true;
  }

  // Unlock audio on first user gesture (required for mobile browsers)
  ['click', 'touchstart', 'keydown'].forEach(function(evt) {
    document.addEventListener(evt, _unlockAudio, { once: false, passive: true, capture: true });
  });

  function playNotifChime() {
    try {
      var ctx = _ensureAudioCtx();
      if (!ctx) return;
      if (ctx.state === 'suspended') ctx.resume();
      var gain = ctx.createGain();
      gain.connect(ctx.destination);
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
      var osc1 = ctx.createOscillator();
      osc1.type = 'sine';
      osc1.frequency.value = 523;
      osc1.connect(gain);
      osc1.start(ctx.currentTime);
      osc1.stop(ctx.currentTime + 0.2);
      var gain2 = ctx.createGain();
      gain2.connect(ctx.destination);
      gain2.gain.setValueAtTime(0.12, ctx.currentTime + 0.2);
      gain2.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.8);
      var osc2 = ctx.createOscillator();
      osc2.type = 'sine';
      osc2.frequency.value = 659;
      osc2.connect(gain2);
      osc2.start(ctx.currentTime + 0.2);
      osc2.stop(ctx.currentTime + 0.45);
    } catch(e) {}
  }

  // ─── Notification Bell System ───
  var _notifInterval = null;
  var _notifFetcher = null; // apiFetch or supFetch
  var _notifBadgeEl = null;
  var _notifPanelEl = null;
  var _notifUnread = 0;
  var _notifPage = null; // which admin/supervisor page context

  function initNotifications(fetcher, pageContext) {
    _notifFetcher = fetcher;
    _notifPage = pageContext || null;
    // Create bell in topbar-right (before logout button)
    var topRight = document.querySelector('.topbar-right');
    if (!topRight) return;

    var bellWrap = document.createElement('div');
    bellWrap.className = 'notif-bell-wrap';
    bellWrap.innerHTML = '<button class="notif-bell" id="notifBell" aria-label="Notifications">' +
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/>' +
      '</svg><span class="notif-badge" id="notifBadge"></span></button>';
    topRight.insertBefore(bellWrap, topRight.firstChild);

    _notifBadgeEl = $('notifBadge');

    // Create dropdown panel
    _notifPanelEl = document.createElement('div');
    _notifPanelEl.className = 'notif-panel';
    _notifPanelEl.id = 'notifPanel';
    _notifPanelEl.innerHTML =
      '<div class="notif-panel-header">' +
        '<div class="notif-header-left"><b>Notifications</b><span class="notif-header-count" id="notifHeaderCount"></span></div>' +
        '<div class="notif-header-actions">' +
          '<button class="notif-action-btn" id="notifMarkAll" title="Mark all read">' +
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>' +
          '</button>' +
          '<button class="notif-action-btn" id="notifClearRead" title="Clear read notifications">' +
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>' +
          '</button>' +
        '</div>' +
      '</div>' +
      '<div class="notif-panel-body" id="notifList"><div class="notif-empty-state">Loading…</div></div>' +
      '<div class="notif-panel-footer" id="notifFooter" style="display:none">' +
        '<button class="notif-load-more" id="notifLoadMore">Load more</button>' +
      '</div>';
    bellWrap.appendChild(_notifPanelEl);

    // Toggle panel
    $('notifBell').addEventListener('click', function(e) {
      e.stopPropagation();
      var isOpen = _notifPanelEl.classList.toggle('open');
      if (isOpen) _loadNotifications();
    });

    // Close on outside click
    document.addEventListener('click', function(e) {
      if (_notifPanelEl && !e.target.closest('.notif-bell-wrap')) {
        _notifPanelEl.classList.remove('open');
      }
    });

    // Close on Escape
    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape' && _notifPanelEl) _notifPanelEl.classList.remove('open');
    });

    // Mark all read
    $('notifMarkAll').addEventListener('click', async function(e) {
      e.stopPropagation();
      await _notifFetcher('/notifications/read-all', { method: 'PATCH' });
      _pollUnreadCount();
      _loadNotifications();
    });

    // Clear read
    $('notifClearRead').addEventListener('click', async function(e) {
      e.stopPropagation();
      await _notifFetcher('/notifications/clear-read', { method: 'DELETE' });
      _loadNotifications();
    });

    // Load more
    $('notifLoadMore').addEventListener('click', function(e) {
      e.stopPropagation();
      var items = document.querySelectorAll('.notif-item');
      _loadNotifications(items.length);
    });

    // Initial poll + interval (every 30s)
    _pollUnreadCount();
    _notifInterval = setInterval(_pollUnreadCount, 30000);
  }

  async function _pollUnreadCount() {
    try {
      var res = await _notifFetcher('/notifications/unread-count');
      if (!res || !res.ok) return;
      var data = await res.json();
      var prev = _notifUnread;
      _notifUnread = data.count || 0;
      _updateBadge(_notifUnread);
      // More unread than before (or than nothing, on a page's first poll): maybe a new one
      if (_notifUnread > prev && prev >= 0) _announceNewNotif();
    } catch (e) { /* silent */ }
  }

  // After the tap that asked for it has finished: the page's "tap outside closes the list" would
  // close it again at once.
  function _openNotifPanel() {
    setTimeout(function () {
      if (!_notifPanelEl) return;
      _notifPanelEl.classList.add('open');
      _loadNotifications();
    }, 0);
  }

  function _ringBell() {
    var bell = $('notifBell');
    if (bell) { bell.classList.add('notif-bell-ring'); setTimeout(function() { bell.classList.remove('notif-bell-ring'); }, 600); }
    playNotifChime();
  }

  // Chime + toast only for a notification newer than the last one this browser announced to
  // this user, so moving between pages does not ring again for the same unread ones (T9).
  async function _announceNewNotif() {
    var u = _notifPage === 'supervisor' ? getSupUser() : getUser();
    var key = 'notifAnnounced:' + (u.id || '');
    try {
      var res, data;
      try {
        res = await _notifFetcher('/notifications?limit=1&offset=0');
        if (res && res.ok) data = await res.json();
      } catch (e) { console.warn('bell: could not check what is new', e); }
      if (!data) { _ringBell(); return; } // cannot tell (no answer, network dropped, Wi-Fi sign-in page): ring, as before
      var n = (data.notifications || [])[0];
      if (!n || n.isRead) return; // already seen
      var last = localStorage.getItem(key);
      if (last && new Date(n.createdAt) <= new Date(last)) return; // announced on an earlier page
      try { localStorage.setItem(key, n.createdAt); } catch (e) { console.warn('bell: last notification not remembered', e); }
      _ringBell();
      var icon = n.type === 'public_complaint' ? '🎫' : n.type === 'ticket_assigned' ? '📋' : n.type === 'ticket_resolved' ? '✅' : '🔔';
      toast(icon + ' ' + (n.title || 'New notification'), 'info', 5000, _openNotifPanel);
    } catch (e) { console.warn('bell: new notification not shown', e); }
  }

  function _updateBadge(count) {
    if (!_notifBadgeEl) return;
    if (count > 0) {
      _notifBadgeEl.textContent = count > 99 ? '99+' : count;
      _notifBadgeEl.style.display = 'flex';
    } else {
      _notifBadgeEl.style.display = 'none';
    }
    // Update header count
    var hc = $('notifHeaderCount');
    if (hc) hc.textContent = count > 0 ? count + ' unread' : '';
  }

  async function _loadNotifications(offset) {
    var listEl = $('notifList');
    if (!listEl) return;
    var isAppend = offset && offset > 0;
    if (!isAppend) listEl.innerHTML = '<div class="notif-empty-state">Loading…</div>';
    try {
      var res = await _notifFetcher('/notifications?limit=20&offset=' + (offset || 0));
      if (!res || !res.ok) { if (!isAppend) listEl.innerHTML = '<div class="notif-empty-state">Could not load notifications</div>'; return; }
      var data = await res.json();
      var notifs = data.notifications || [];
      _notifUnread = data.unread || 0;
      _updateBadge(_notifUnread);

      if (!notifs.length && !isAppend) {
        listEl.innerHTML = '<div class="notif-empty-state">' +
          '<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="var(--text-light)" stroke-width="1.5" style="margin-bottom:.4rem"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>' +
          '<div>No notifications yet</div>' +
          '<div style="font-size:.7rem;margin-top:.15rem;color:var(--text-light)">You\'ll be notified about tickets & complaints</div>' +
          '</div>';
        $('notifFooter').style.display = 'none';
        return;
      }

      var html = isAppend ? '' : '';
      // When appending (load more), find the actual last date-group header in the list
      // so we don't emit a duplicate header for the same day.
      // NOTE: :last-of-type matches the last <div> among siblings, NOT the last element
      // with that class — so we must use querySelectorAll + pop instead.
      var _allGroups = isAppend ? listEl.querySelectorAll('.notif-date-group') : [];
      var lastDateGroup = isAppend ? (_allGroups[_allGroups.length - 1]?.textContent || '') : '';
      for (var i = 0; i < notifs.length; i++) {
        var n = notifs[i];
        var dateGroup = _getDateGroup(n.createdAt);
        if (dateGroup !== lastDateGroup) {
          html += '<div class="notif-date-group">' + dateGroup + '</div>';
          lastDateGroup = dateGroup;
        }
        var icon = _getNotifIcon(n.type);
        var ago = _timeAgo(n.createdAt);
        var readCls = n.isRead ? ' read' : '';
        var typeLabel = _getTypeLabel(n.type);
        html += '<div class="notif-item' + readCls + '" data-id="' + n.id + '" data-entity="' + (n.entityId || '') + '" data-type="' + (n.type || '') + '">' +
          '<div class="notif-icon-wrap"><span class="notif-icon">' + icon + '</span></div>' +
          '<div class="notif-content">' +
            '<div class="notif-item-header"><span class="notif-type-label">' + typeLabel + '</span><span class="notif-time">' + ago + '</span></div>' +
            '<div class="notif-title">' + esc(n.title) + '</div>' +
            (n.body ? '<div class="notif-body">' + esc(n.body) + '</div>' : '') +
          '</div>' +
          '<button class="notif-delete-btn" title="Delete" data-nid="' + n.id + '">&times;</button>' +
        '</div>';
      }

      if (isAppend) {
        listEl.insertAdjacentHTML('beforeend', html);
      } else {
        listEl.innerHTML = html;
      }

      // Show/hide load more
      var totalLoaded = (offset || 0) + notifs.length;
      $('notifFooter').style.display = totalLoaded < data.total ? '' : 'none';

      // Bind click handlers
      _bindNotifClicks(listEl);
    } catch (e) { if (!isAppend) listEl.innerHTML = '<div class="notif-empty-state">Error loading notifications</div>'; }
  }

  function _bindNotifClicks(listEl) {
    listEl.querySelectorAll('.notif-item').forEach(function(el) {
      if (el._bound) return;
      el._bound = true;
      el.addEventListener('click', function(e) {
        if (e.target.closest('.notif-delete-btn')) return;
        var nId = el.dataset.id;
        var entityId = el.dataset.entity;
        var type = el.dataset.type;
        if (!el.classList.contains('read')) {
          _notifFetcher('/notifications/' + nId + '/read', { method: 'PATCH' }).then(function() { _pollUnreadCount(); });
          el.classList.add('read');
        }
        // Navigate to relevant page with ticket ID
        if (entityId && ['ticket_assigned', 'ticket_resolved', 'public_complaint', 'nursing_complaint', 'ticket_review_rejected'].indexOf(type) !== -1) {
          _notifPanelEl.classList.remove('open');
          var base = _notifPage === 'supervisor' ? orgPath('supervisor-tickets') : orgPath('admin-tickets');
          window.location.href = base + '?ticket=' + entityId;
        }
      });
      // Delete button
      var delBtn = el.querySelector('.notif-delete-btn');
      if (delBtn) {
        delBtn.addEventListener('click', function(e) {
          e.stopPropagation();
          var nId = delBtn.dataset.nid;
          el.style.opacity = '0'; el.style.height = '0'; el.style.padding = '0'; el.style.overflow = 'hidden';
          el.style.transition = 'all .2s ease';
          setTimeout(function() { el.remove(); }, 200);
          _notifFetcher('/notifications/' + nId, { method: 'DELETE' }).then(function() { _pollUnreadCount(); });
        });
      }
    });
  }

  function _getNotifIcon(type) {
    switch (type) {
      case 'ticket_assigned': return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--primary)" stroke-width="2"><path d="M16 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>';
      case 'ticket_resolved': return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--success)" stroke-width="2"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>';
      case 'public_complaint': return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--warning-text)" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
      default: return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>';
    }
  }

  function _getTypeLabel(type) {
    switch (type) {
      case 'ticket_assigned': return 'Assigned';
      case 'ticket_resolved': return 'Resolved';
      case 'public_complaint': return 'Complaint';
      default: return 'Notification';
    }
  }

  function _getDateGroup(dateStr) {
    var d = new Date(dateStr);
    var today = new Date();
    today.setHours(0,0,0,0);
    var yest = new Date(today); yest.setDate(yest.getDate() - 1);
    var ts = new Date(d); ts.setHours(0,0,0,0);
    if (ts.getTime() === today.getTime()) return 'Today';
    if (ts.getTime() === yest.getTime()) return 'Yesterday';
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function _timeAgo(dateStr) {
    var ms = Date.now() - new Date(dateStr).getTime();
    var mins = Math.floor(ms / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + ' min ago';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    var days = Math.floor(hrs / 24);
    if (days < 7) return days + 'd ago';
    return new Date(dateStr).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  }

  function stopNotifications() {
    if (_notifInterval) { clearInterval(_notifInterval); _notifInterval = null; }
  }

  // ─── Dynamic Manifest & SW Registration ───
  function initModulePWA() {
    var slug = getOrgSlug();
    var mod = getModule();
    if (!slug || !mod) return;

    var scope = '/' + slug + '/' + mod + '/';

    // Set manifest link dynamically
    var manifestLink = document.querySelector('link[rel="manifest"]');
    if (manifestLink) {
      manifestLink.href = scope + 'manifest.json';
    } else {
      var link = document.createElement('link');
      link.rel = 'manifest';
      link.href = scope + 'manifest.json';
      document.head.appendChild(link);
    }

    // Register module-scoped service worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register(scope + 'sw.js', { scope: scope }).catch(function(e) { console.warn('service worker not registered', e); });
    }
  }

  // ─── Org Module Cache ───
  // The page's own sign-in asks: an admin page used the supervisor's whenever one was signed in on
  // the same device (Q12). Pages of neither kind keep the old rule.
  function _meFetcher() {
    return SUP_PAGE ? supFetchJson : (ADMIN_PAGE || SA_PAGE) ? apiFetchJson : getSupToken() ? supFetchJson : apiFetchJson;
  }
  var _orgModulesCache = null;
  var _orgModulesPromise = null;
  function getOrgModules() {
    if (_orgModulesCache) return Promise.resolve(_orgModulesCache);
    if (_orgModulesPromise) return _orgModulesPromise;
    var fetcher = _meFetcher();
    _orgModulesPromise = fetcher('/auth/me').then(function(me) {
      _orgModulesCache = (me && me.org && me.org.enabledModules) || ['hk'];
      return _orgModulesCache;
    }).catch(function() { return ['hk']; });
    return _orgModulesPromise;
  }
  function hasModule(mod) {
    return getOrgModules().then(function(mods) { return mods.indexOf(mod) !== -1; });
  }

  // ─── Attendance Mode Cache ───
  var _attModeCache = null;
  var _attModePromise = null;
  var _clockTimes = false;
  function getAttendanceMode() {
    if (_attModeCache) return Promise.resolve(_attModeCache);
    if (_attModePromise) return _attModePromise;
    var fetcher = _meFetcher();
    // A failed load (dead spot, a deploy's few seconds) used to give "basic" for the whole page,
    // dropping an advanced hospital's selfie-or-reason rule: use the last mode this hospital really
    // had, and ask again next time (master audit M18).
    var key = 'attMode:' + (getOrgSlug() || '');
    var notLoaded = function () { _attModePromise = null; return localStorage.getItem(key) || 'basic'; };
    _attModePromise = fetcher('/auth/me').then(function(me) {
      var mode = me && me.org && me.org.attendanceMode;
      if (!mode) return notLoaded();
      _attModeCache = mode;
      _clockTimes = !!me.org.clockTimes;
      try { localStorage.setItem(key, mode); } catch (e) { console.warn('attendance mode not remembered', e); }
      return mode;
    }).catch(function(e) { console.warn('attendance mode not loaded', e); return notLoaded(); });
    return _attModePromise;
  }

  // Whether the hospital keeps start and finish times (setting 'attendance.clockTimes'). When it
  // cannot be loaded: no. Nobody is asked about times because of a weak network.
  function getClockTimes() {
    return getAttendanceMode().then(function() { return _clockTimes; }); // the same answer: no request of its own
  }

  // ─── Public API ───
  return {
    $: $, esc: esc, escJs: escJs, fmtDate: fmtDate, fmtDateShort: fmtDateShort, fmtWhen: fmtWhen,
    getOrgSlug: getOrgSlug, orgPath: orgPath,
    getModule: getModule, modulePath: modulePath,
    getToken: getToken, getSupToken: getSupToken, getUser: getUser, getSupUser: getSupUser, supOrgElsewhere: supOrgElsewhere,
    adminHeaders: adminHeaders, supHeaders: supHeaders,
    apiFetch: apiFetch, apiFetchJson: apiFetchJson,
    supFetch: supFetch, supFetchJson: supFetchJson,
    logout: logout, logoutSA: logoutSA, logoutSup: logoutSup,
    toast: toast, confirmDialog: confirmDialog, promptDialog: promptDialog,
    initAdmin: initAdmin, initSupervisor: initSupervisor,
    initModulePWA: initModulePWA, keepOrgBrand: _keepOrgBrand,
    buildUserMenu: _buildUserMenu,
    initNotifications: initNotifications, stopNotifications: stopNotifications,
    showSkeleton: showSkeleton, showSkeletonCards: showSkeletonCards, showSkeletonRows: showSkeletonRows,
    showError: showError, hideError: hideError,
    openModal: openModal, closeModal: closeModal,
    enqueueRetry: enqueueRetry,
    getImageUploadLimitBytes: getImageUploadLimitBytes,
    getImageUploadLimitLabel: getImageUploadLimitLabel,
    imgUrl: imgUrl, keepPhotoToken: keepPhotoToken,
    playNotifChime: playNotifChime,
    getOrgModules: getOrgModules, hasModule: hasModule,
    getAttendanceMode: getAttendanceMode, getClockTimes: getClockTimes
  };
})();

// Register service worker — for module-scoped pages, initModulePWA handles it
// This fallback is for non-module pages (landing, superadmin, etc.). A module page
// (/{org}/{mod}/{page}) registers only its module worker: with both, each deleted the other's
// cache, so the offline page was never kept (U3).
if ('serviceWorker' in navigator && location.pathname.split('/').filter(Boolean).length < 3) {
  navigator.serviceWorker.register('/sw.js').catch(function(e) { console.warn('service worker not registered', e); });
}

// The module worker keeps the scan and cleaning screens' look-ups on the phone, so a room opens
// without network (M9). They belong to the sign-in that stored them: cleared at every sign-in and
// sign-out (also the same person's next one: older answers are never served again and would pile up).
(function () {
  var who = (App.getSupToken() || '').slice(-16) + '|' + (App.getToken() || '').slice(-16);
  if (!window.caches || localStorage.getItem('keptAnswersFor') === who) return;
  caches.delete('kodspot-answers').then(function () { localStorage.setItem('keptAnswersFor', who); })
    .catch(function(e) { console.warn('kept answers not cleared', e); });
})();

// Global error boundary — prevent white-screen crashes
window.addEventListener('unhandledrejection', function(e) {
  console.error('Unhandled promise rejection:', e.reason);
});

// Lock PWA to portrait orientation
try {
  if (screen.orientation && screen.orientation.lock) {
    screen.orientation.lock('portrait').catch(function() {});
  }
} catch(e) {}

// Inject landscape advisory overlay (CSS shows it only on mobile landscape)
(function() {
  var adv = document.createElement('div');
  adv.className = 'landscape-advisory';
  adv.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/></svg>' +
    '<h3>Please rotate your device</h3>' +
    '<p>This app works best in portrait mode.<br>Turn your phone upright for the best experience.</p>';
  document.body.appendChild(adv);
})();

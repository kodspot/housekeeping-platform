// Phone outbox for cleaning records (plan P2, owner OK 2026-12-07), floor check-ins
// (item.kind 'checkin', floor check-in step 4: scanned without network, sent later) and
// vacant-room marks (kind 'vacant' with one photo, kind 'occupied'). Pressing Submit saves
// the record and its photos on the phone first (IndexedDB, built into every browser), so
// the supervisor can go to the next room at once. Records are sent from here, one at a
// time, on any supervisor page, and kept until the server has them: a bad network, the
// next room's page, or Android closing Chrome does not lose them (bugs D6, U5).
// The same pattern as Workbox background sync (requests kept in IndexedDB and replayed).
//
//   Outbox.add(item)  -> Promise (rejects if the phone cannot store it: send directly then)
//   Outbox.sendNow()  -> send what is waiting
//   window events: 'outbox:sent' {clientRef, record}, 'outbox:failed' {clientRef, error},
//                  'outbox:waiting' {clientRef}
//
// Each record carries clientRef (the server saves it once) and submittedAt + sentAt (the
// server judges it at the moment Submit was pressed). Records belong to the supervisor who
// made them and are sent only while that supervisor is signed in.
(function () {
  var DB_NAME = 'kodspot-phone';
  var RETRY_MS = [5000, 15000, 30000, 60000, 120000];
  var dbPromise = null;
  var sending = false;
  var sendAgain = false; // asked to send while a send was running
  var retryTimer = null;
  var attempt = 0;
  var tries = {}; // clientRef -> failed sends since this page opened
  var OPEN_MS = 8000; // storage that never answers counts as unavailable

  function db() {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        if (!window.indexedDB) { reject(new Error('IndexedDB not available')); return; }
        var req = indexedDB.open(DB_NAME, 1);
        setTimeout(function () { reject(new Error('phone storage did not answer')); }, OPEN_MS); // no effect once open
        req.onupgradeneeded = function () {
          req.result.createObjectStore('outbox', { keyPath: 'clientRef' });
          req.result.createObjectStore('drafts', { keyPath: 'key' }); // cleaning screen drafts (P1)
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
      dbPromise.catch(function (e) { console.error('outbox: phone storage unavailable', e); dbPromise = null; });
    }
    return dbPromise;
  }

  function tx(store, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var t = d.transaction(store, mode);
        var result = fn(t.objectStore(store));
        t.oncomplete = function () { resolve(result && 'result' in result ? result.result : undefined); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  function newRef() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function me() { return (App.getSupUser() || {}).id || ''; }

  function emit(name, detail) { window.dispatchEvent(new CustomEvent(name, { detail: detail })); }

  function all() { return tx('outbox', 'readonly', function (s) { return s.getAll(); }); }

  function add(item) {
    item.clientRef = item.clientRef || newRef();
    item.supervisorId = me();
    item.status = 'waiting';
    return tx('outbox', 'readwrite', function (s) { s.put(item); }).then(function () {
      // Ask the browser not to clear this storage when the phone is short of space.
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function (e) { console.warn('outbox: persist refused', e); });
      showBadge();
      setTimeout(sendNow, 0);
      return item.clientRef;
    });
  }

  function remove(ref) { return tx('outbox', 'readwrite', function (s) { s.delete(ref); }).then(showBadge); }

  function formFor(item) {
    var fd = new FormData();
    fd.append('locationId', item.locationId);
    fd.append('shift', item.shift);
    fd.append('notes', item.notes || '');
    fd.append('workerIds', JSON.stringify(item.workerIds || []));
    if (item.lateReason) fd.append('lateReason', item.lateReason);
    if (item.extraReason) fd.append('extraReason', item.extraReason); // an extra cleaning of a room already cleaned in this round
    fd.append('clientRef', item.clientRef);
    fd.append('submittedAt', String(item.submittedAt));
    fd.append('sentAt', String(Date.now()));
    (item.photos || []).forEach(function (p, i) { fd.append('image', p, 'photo' + (i + 1) + '.jpg'); });
    return fd;
  }

  // A floor check-in: the scanned place (id, or the code when it could not be looked up) and
  // how long ago it was scanned by this phone's clock, so a wrong clock cannot move it.
  function checkInRequest(item) {
    var body = { clientRef: item.clientRef, scannedAgoMs: Math.max(0, Date.now() - item.submittedAt) };
    if (item.locationId) body.locationId = item.locationId; else body.qrCode = item.qrCode;
    return fetch('/api/floor-check-ins', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, App.supHeaders()),
      body: JSON.stringify(body)
    });
  }

  // Vacant rooms: "Room empty" (one photo) and "Patient is here now", with how long ago
  // each was pressed by this phone's clock.
  function vacantRequest(item) {
    var fd = new FormData();
    fd.append('locationId', item.locationId);
    fd.append('clientRef', item.clientRef);
    fd.append('agoMs', String(Math.max(0, Date.now() - item.submittedAt)));
    fd.append('image', item.photos[0], 'vacant.jpg');
    return fetch('/api/room-vacancies', { method: 'POST', headers: App.supHeaders(), body: fd });
  }
  function occupiedRequest(item) {
    return fetch('/api/room-vacancies/occupied', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, App.supHeaders()),
      body: JSON.stringify({ locationId: item.locationId, agoMs: Math.max(0, Date.now() - item.submittedAt) })
    });
  }
  var SENDERS = { checkin: checkInRequest, vacant: vacantRequest, occupied: occupiedRequest };
  var isMark = function (i) { return i.kind === 'vacant' || i.kind === 'occupied'; };

  // Sent only when the answer is the app's own JSON naming this record: a Wi-Fi sign-in page
  // or a proxy can answer 200 with a web page of its own (master plan M50).
  function namesRecord(item, a) {
    if (!a) return false;
    if (item.kind === 'occupied') return typeof a.ended === 'number'; // { ended: n }, no record of its own
    var rec = item.kind === 'checkin' ? a.checkIn : item.kind === 'vacant' ? a.vacancy : a;
    // An app version without record numbers (after going back) names the saved room instead.
    return !!rec && (rec.clientRef === item.clientRef || (!item.kind && !('clientRef' in rec) && !!rec.id && rec.locationId === item.locationId));
  }

  // Every record still waiting is told, not only the first: a newer room's screen would
  // otherwise show "Sending…" until the network returns.
  function retryLater(refs) {
    refs.forEach(function (ref) { emit('outbox:waiting', { clientRef: ref }); });
    clearTimeout(retryTimer);
    retryTimer = setTimeout(sendNow, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
    attempt++;
  }

  // Sends waiting records one by one. Stops at the first network problem and tries again
  // later (or when the network or the page comes back). A cleaning record that keeps failing
  // (its photo cannot be read, the server fails on it) is passed over, so it cannot hold back
  // the other rooms; records of its own room keep their order behind it.
  async function sendNow() {
    if (!App.getSupToken()) return;
    // One send at a time; a record saved meanwhile goes on the next pass, not at the next
    // page or network change.
    if (sending) { sendAgain = true; return; }
    sending = true;
    sendAgain = false;
    clearTimeout(retryTimer);
    try {
      var items = (await all()).filter(function (i) { return i.status === 'waiting' && i.supervisorId === me(); });
      items.sort(function (a, b) { return a.submittedAt - b.submittedAt; });
      var passed = null, left = []; // the record passed over, and what stays waiting because of it
      // true: this one is passed over, go on with the next. false: stop here, all wait.
      var failedSend = function (k) {
        var it = items[k];
        tries[it.clientRef] = (tries[it.clientRef] || 0) + 1;
        if (!passed && !it.kind && tries[it.clientRef] >= 3 && k < items.length - 1) { passed = it; left.push(it.clientRef); return true; }
        retryLater(left.concat(items.slice(k).map(function (i) { return i.clientRef; })));
        return false;
      };
      for (var k = 0; k < items.length; k++) {
        var item = items[k];
        if (passed && item.locationId === passed.locationId) { left.push(item.clientRef); continue; }
        var res;
        try {
          res = SENDERS[item.kind]
            ? await SENDERS[item.kind](item)
            : await fetch('/api/cleaning-records', { method: 'POST', headers: App.supHeaders(), body: formFor(item) });
        } catch (netErr) {
          console.warn('outbox: no network, will retry', netErr);
          if (failedSend(k)) continue;
          return;
        }
        if (res.status === 401) return; // signed out: kept until this supervisor signs in again
        if (res.ok) {
          var record = await res.json().catch(function (e) { console.warn('outbox: answer was not JSON', e); return null; });
          if (!namesRecord(item, record)) {
            console.warn('outbox: the answer was not from the app, will retry', res.status);
            if (failedSend(k)) continue;
            return;
          }
          await remove(item.clientRef);
          delete tries[item.clientRef];
          if (!passed) attempt = 0;
          // Saved, but the photo store lost a photo: she is told, wherever she is by now.
          if (record._warning && App.toast) App.toast((item.locationName || 'Room') + ': ' + record._warning, 'warning', 8000);
          emit('outbox:sent', { clientRef: item.clientRef, kind: item.kind || 'cleaning', record: record, photoCount: (item.photos || []).length });
          continue;
        }
        if (res.status >= 500 || res.status === 429 || res.status === 408) {
          console.warn('outbox: server busy, will retry', res.status);
          if (failedSend(k)) continue;
          return;
        }
        // The server refused it (for example already cleaned by someone else): keep it, with
        // its photos as evidence, and show the reason; the supervisor opens it again to fix
        // it (a cleaning record) or removes it.
        var data = await res.json().catch(function (e) { console.warn('outbox: answer was not JSON', e); return {}; });
        // Not about the record: the hospital is suspended for now. Kept waiting, as when
        // signed out, and sent once it is active again.
        if (data && data.code === 'ORG_INACTIVE') return;
        item.status = 'failed';
        item.error = (data && data.error) || ('Refused (' + res.status + ')');
        item.code = (data && data.code) || null; // why, so "Open again" can offer the right fix
        await tx('outbox', 'readwrite', function (s) { s.put(item); });
        emit('outbox:failed', { clientRef: item.clientRef, error: item.error });
      }
      if (left.length) retryLater(left);
    } catch (e) {
      console.error('outbox: sending stopped', e);
    } finally {
      sending = false;
      showBadge();
      if (sendAgain) setTimeout(sendNow, 0);
    }
  }

  // "N waiting to send" / "N not saved" note on supervisor pages; tap for the list.
  async function showBadge() {
    var items;
    try { items = (await all()).filter(function (i) { return i.supervisorId === me(); }); } catch (e) { return; }
    var el = document.getElementById('outboxBadge');
    var spacer = document.getElementById('outboxSpacer');
    if (!items.length) { if (el) el.remove(); if (spacer) spacer.remove(); return; }
    if (!spacer) {
      // Room at the end of the page for the note: scrolled to the end, the last content
      // (the Submit or Save button) rests above it (BUGS.md U6). Keep it taller than the
      // note's own strip (8 px + the note's height).
      spacer = document.createElement('div');
      spacer.id = 'outboxSpacer';
      spacer.style.height = '56px';
      document.body.appendChild(spacer);
    }
    if (!el) {
      el = document.createElement('button');
      el.id = 'outboxBadge';
      el.type = 'button';
      el.style.cssText = 'position:fixed;left:50%;bottom:calc(8px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:900;border:0;border-radius:999px;padding:.5rem .95rem;font-size:.78rem;font-weight:600;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.25)';
      el.onclick = showList;
      document.body.appendChild(el);
    }
    var failed = items.filter(function (i) { return i.status === 'failed'; }).length;
    var checkIns = items.filter(function (i) { return i.status !== 'failed' && i.kind === 'checkin'; }).length;
    var marks = items.filter(function (i) { return i.status !== 'failed' && isMark(i); }).length;
    var waiting = items.length - failed - checkIns - marks;
    var parts = [];
    if (waiting) parts.push(waiting + (waiting === 1 ? ' room' : ' rooms'));
    if (marks) parts.push(marks + (marks === 1 ? ' room update' : ' room updates'));
    if (checkIns) parts.push(checkIns + (checkIns === 1 ? ' floor check-in' : ' floor check-ins'));
    el.style.background = failed ? 'var(--danger, #dc2626)' : 'var(--primary, #2563eb)';
    el.textContent = failed
      ? '⚠ ' + failed + ' not saved — tap to see'
      : '⏳ ' + parts.join(' and ') + ' waiting to send';
  }

  // A refused cleaning record opens again as its room's form, photos and ticks included, to
  // be fixed and submitted (supervisor-clean.html ?reopen=).
  function reopenUrl(i) {
    return App.orgPath('supervisor-clean') + '?locationId=' + encodeURIComponent(i.locationId) + '&name=' + encodeURIComponent(i.locationName || '') +
      (i.floorId ? '&floorId=' + encodeURIComponent(i.floorId) : '') + '&reopen=' + encodeURIComponent(i.clientRef);
  }

  async function showList() {
    var items = (await all()).filter(function (i) { return i.supervisorId === me(); });
    var rows = items.map(function (i) {
      var when = (App.fmtWhen || App.fmtDate)(i.submittedAt); // with the date: a record can wait here for days (fmtDate: an older kept app.js)
      var what = i.kind === 'checkin' ? 'Floor check-in: ' + (i.locationName || i.qrCode || '')
        : i.kind === 'vacant' ? 'Room empty: ' + (i.locationName || '')
        : i.kind === 'occupied' ? 'Patient is here now: ' + (i.locationName || '')
        : (i.locationName || 'Room');
      return '<div style="padding:.55rem 0;border-bottom:1px solid var(--border)"><b>' + App.esc(what) + '</b> · ' + App.esc(when) +
        (i.status === 'failed'
          ? '<div style="color:var(--danger);font-size:.78rem">Not saved: ' + App.esc(i.error) + '</div>' +
            (i.kind ? '' : '<a class="btn btn-primary btn-sm" style="text-decoration:none;margin-right:.4rem" href="' + App.esc(reopenUrl(i)) + '">Open again</a>') +
            '<button type="button" class="btn btn-ghost btn-sm" data-remove="' + App.esc(i.clientRef) + '">Remove</button>'
          : '<div style="color:var(--text-muted);font-size:.78rem">Waiting to send — it goes automatically when the network is back.</div>') +
        '</div>';
    }).join('');
    var ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.45);display:flex;align-items:flex-end;justify-content:center';
    ov.innerHTML = '<div style="background:var(--surface,#fff);color:var(--text);width:100%;max-width:480px;max-height:70vh;overflow:auto;border-radius:14px 14px 0 0;padding:1rem">' +
      '<div style="font-weight:700;margin-bottom:.4rem">Waiting on this phone</div>' + (rows || 'Nothing waiting.') +
      '<button type="button" class="btn btn-primary btn-block" id="outboxClose" style="margin-top:.8rem">Close</button></div>';
    ov.onclick = function (e) {
      var ref = e.target.getAttribute && e.target.getAttribute('data-remove');
      if (ref) {
        ov.remove(); // the question box must be on top
        App.confirmDialog('Remove this record from the phone? It was not saved on the server.').then(function (yes) {
          return yes ? remove(ref) : null;
        }).then(showList);
        return;
      }
      if (e.target === ov || e.target.id === 'outboxClose') ov.remove();
    };
    document.body.appendChild(ov);
  }

  window.addEventListener('online', function () { attempt = 0; sendNow(); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') sendNow(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { showBadge(); sendNow(); });
  else { showBadge(); sendNow(); }

  window.Outbox = { add: add, sendNow: sendNow, all: all, remove: remove, store: tx, reopenUrl: reopenUrl };
})();

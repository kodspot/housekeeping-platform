(function () {
  if (!window.App) return;

  var esc = App.esc || function (s) { return String(s || ''); };
  var state = { items: [], loading: false, saving: false };

  function normalizeItems(items) {
    if (!Array.isArray(items)) return [];
    var out = [];
    for (var i = 0; i < items.length && out.length < 12; i++) {
      var r = items[i] || {};
      var name = String(r.name || '').trim();
      var designation = String(r.designation || '').trim();
      var signatureLabel = String(r.signatureLabel || '').trim();
      if (!name && !designation) continue;
      out.push({
        name: name.slice(0, 120),
        designation: designation.slice(0, 140),
        signatureLabel: (signatureLabel || 'Signature').slice(0, 40)
      });
    }
    return out;
  }

  function ensureModal() {
    if (document.getElementById('reportSignatoriesModal')) return;
    var overlay = document.createElement('div');
    overlay.id = 'reportSignatoriesModal';
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
      '<div class="modal" style="max-width:min(860px,calc(100vw - 1rem));max-height:86vh;overflow:auto">' +
        '<h2 class="modal-title">Report Signatories</h2>' +
        '<p style="font-size:.82rem;color:var(--text-muted);margin:0 0 .8rem">' +
          'These entries are printed at the bottom of exported PDFs (dashboard report and attendance report). ' +
          'Arrange rows to set hierarchy order.' +
        '</p>' +
        '<div id="rsRows"></div>' +
        '<div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.65rem">' +
          '<button type="button" class="btn btn-outline btn-sm" id="rsAddBtn">+ Add Signatory</button>' +
          '<button type="button" class="btn btn-outline btn-sm" id="rsClearBtn">Clear All</button>' +
        '</div>' +
        '<div style="margin-top:.65rem;padding:.5rem .65rem;border:1px dashed var(--border);border-radius:10px;background:var(--surface-2);font-size:.76rem;color:var(--text-muted)">' +
          'Example: Prof. Sunanda Rohan - Incharge Housekeeping | Prof. Vinayak Harogopp - Coordinator Housekeeping | Dr. Nanadakumar G - Principal' +
        '</div>' +
        '<div class="modal-actions" style="margin-top:.85rem">' +
          '<button type="button" class="btn btn-outline" onclick="App.closeModal(\'reportSignatoriesModal\')">Cancel</button>' +
          '<button type="button" class="btn btn-primary" id="rsSaveBtn">Save Signatories</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);

    document.getElementById('rsAddBtn').addEventListener('click', function () {
      collectFromDom();
      if (state.items.length >= 12) {
        App.toast('Maximum 12 signatories allowed', 'warning');
        return;
      }
      state.items.push({ name: '', designation: '', signatureLabel: 'Signature' });
      renderRows();
      var last = document.querySelector('#rsRows .rs-row:last-child input[data-field="name"]');
      if (last) last.focus();
    });

    document.getElementById('rsClearBtn').addEventListener('click', function () {
      state.items = [];
      renderRows();
    });

    document.getElementById('rsSaveBtn').addEventListener('click', save);

    overlay.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-rs-action]');
      if (!btn) return;
      collectFromDom();
      var idx = parseInt(btn.getAttribute('data-index'), 10);
      var action = btn.getAttribute('data-rs-action');
      if (isNaN(idx) || idx < 0 || idx >= state.items.length) return;

      if (action === 'up' && idx > 0) {
        var t1 = state.items[idx - 1];
        state.items[idx - 1] = state.items[idx];
        state.items[idx] = t1;
      } else if (action === 'down' && idx < state.items.length - 1) {
        var t2 = state.items[idx + 1];
        state.items[idx + 1] = state.items[idx];
        state.items[idx] = t2;
      } else if (action === 'delete') {
        state.items.splice(idx, 1);
      }
      renderRows();
    });
  }

  function renderRows() {
    var host = document.getElementById('rsRows');
    if (!host) return;

    if (!state.items.length) {
      host.innerHTML = '<div style="padding:.8rem;border:1px dashed var(--border);border-radius:10px;color:var(--text-muted);font-size:.82rem">No signatories yet. Click "Add Signatory" to create one.</div>';
      return;
    }

    var html = '';
    for (var i = 0; i < state.items.length; i++) {
      var row = state.items[i];
      html +=
        '<div class="rs-row" style="display:grid;grid-template-columns:34px 1.3fr 1.5fr 1fr auto;gap:.45rem;align-items:center;border:1px solid var(--border);border-radius:10px;padding:.45rem .5rem;margin-bottom:.45rem">' +
          '<div style="font-size:.72rem;font-weight:700;color:var(--text-muted);text-align:center">' + (i + 1) + '</div>' +
          '<input class="form-control" data-field="name" data-index="' + i + '" placeholder="Name" value="' + esc(row.name) + '" maxlength="120" style="font-size:.78rem;padding:.4rem .5rem">' +
          '<input class="form-control" data-field="designation" data-index="' + i + '" placeholder="Designation" value="' + esc(row.designation) + '" maxlength="140" style="font-size:.78rem;padding:.4rem .5rem">' +
          '<input class="form-control" data-field="signatureLabel" data-index="' + i + '" placeholder="Signature label" value="' + esc(row.signatureLabel || 'Signature') + '" maxlength="40" style="font-size:.78rem;padding:.4rem .5rem">' +
          '<div style="display:flex;gap:.3rem">' +
            '<button type="button" class="btn btn-outline btn-sm" data-rs-action="up" data-index="' + i + '" title="Move up" style="padding:.2rem .38rem">↑</button>' +
            '<button type="button" class="btn btn-outline btn-sm" data-rs-action="down" data-index="' + i + '" title="Move down" style="padding:.2rem .38rem">↓</button>' +
            '<button type="button" class="btn btn-danger btn-sm" data-rs-action="delete" data-index="' + i + '" title="Remove" style="padding:.2rem .4rem">×</button>' +
          '</div>' +
        '</div>';
    }

    host.innerHTML = html;

    if (window.matchMedia && window.matchMedia('(max-width: 780px)').matches) {
      var rows = host.querySelectorAll('.rs-row');
      for (var r = 0; r < rows.length; r++) {
        rows[r].style.gridTemplateColumns = '1fr';
      }
    }
  }

  function collectFromDom() {
    var modal = document.getElementById('reportSignatoriesModal');
    if (!modal) return;
    var rows = [];
    var items = modal.querySelectorAll('.rs-row');
    for (var i = 0; i < items.length; i++) {
      var node = items[i];
      rows.push({
        name: (node.querySelector('input[data-field="name"]') || {}).value || '',
        designation: (node.querySelector('input[data-field="designation"]') || {}).value || '',
        signatureLabel: (node.querySelector('input[data-field="signatureLabel"]') || {}).value || 'Signature'
      });
    }
    state.items = normalizeItems(rows);
  }

  async function load() {
    if (state.loading) return;
    state.loading = true;
    try {
      var data = await App.apiFetchJson('/reports/signatories');
      state.items = normalizeItems((data && data.signatories) || []);
      renderRows();
    } catch (_) {
      App.toast('Failed to load signatories', 'error');
      state.items = [];
      renderRows();
    }
    state.loading = false;
  }

  async function save() {
    if (state.saving) return;
    collectFromDom();
    state.saving = true;
    var btn = document.getElementById('rsSaveBtn');
    var oldTxt = btn ? btn.textContent : 'Save Signatories';
    if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }

    try {
      var payload = normalizeItems(state.items);
      var res = await App.apiFetchJson('/reports/signatories', {
        method: 'PUT',
        body: JSON.stringify({ signatories: payload })
      });
      if (!res || res.error) {
        App.toast('Failed to save signatories', 'error');
      } else {
        state.items = normalizeItems(res.signatories || payload);
        App.toast('Signatories updated', 'success');
        App.closeModal('reportSignatoriesModal');
      }
    } catch (_) {
      App.toast('Failed to save signatories', 'error');
    }

    if (btn) { btn.disabled = false; btn.textContent = oldTxt; }
    state.saving = false;
  }

  async function openEditor() {
    ensureModal();
    await load();
    App.openModal('reportSignatoriesModal');
  }

  App.reportSignatories = {
    openEditor: openEditor,
    load: load,
    save: save
  };
})();

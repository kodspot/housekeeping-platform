# Code Reference — Key Changes

## File: `apps/api/public/supervisor-attendance.html`

### 1. New CSS Classes

```css
/* Styled Select/Dropdown */
.shift-select-wrapper{
  flex:1;min-width:0;position:relative
}
.shift-select-styled{
  width:100%;font-size:.82rem;padding:.5rem .6rem;
  background:var(--surface);border:1px solid var(--border);
  border-radius:var(--radius);color:var(--text);
  min-height:var(--touch-min);cursor:pointer;
  appearance:none;-webkit-appearance:none;-moz-appearance:none;
  padding-right:2rem
}
.shift-select-wrapper::after{
  content:'▼';position:absolute;right:.6rem;top:50%;
  transform:translateY(-50%);pointer-events:none;
  font-size:.65rem;color:var(--text-muted)
}

/* Floor badges */
.floor-badges{
  display:flex;gap:.35rem;flex-wrap:wrap;
  padding:.35rem .6rem;background:rgba(14,165,164,.04);
  border:1px solid rgba(14,165,164,.15);
  border-radius:var(--radius);margin-bottom:.75rem;
  align-items:center
}
.floor-badges.hidden{display:none}
.floor-badges-label{
  font-size:.62rem;font-weight:700;
  color:var(--text-muted);text-transform:uppercase;
  letter-spacing:.04em;margin-right:.3rem
}
.floor-badge{
  display:inline-flex;align-items:center;gap:.3rem;
  padding:.25rem .5rem;background:var(--surface);
  border:1px solid var(--primary);border-radius:999px;
  font-size:.72rem;font-weight:600;color:var(--primary);
  cursor:pointer
}
.floor-badge.active{
  background:var(--primary);color:#fff;border-color:var(--primary)
}

/* Multi-floor selection */
.setup-action-bar{
  display:flex;gap:.5rem;margin-bottom:.85rem;align-items:center
}
.setup-action-count{
  font-size:.72rem;color:var(--text-muted);font-weight:600;flex:1
}
.setup-action-btn{
  padding:.4rem .75rem;font-size:.75rem;font-weight:600;
  border-radius:var(--radius);border:1px solid var(--border);
  background:var(--surface);color:var(--text-muted);
  cursor:pointer;transition:all .15s;
  min-height:var(--touch-min)
}
.setup-action-btn.primary{
  background:var(--primary);color:#fff;border-color:var(--primary)
}
.setup-action-btn.primary:disabled{opacity:.5;cursor:not-allowed}
```

### 2. HTML Structure

```html
<!-- Filter bar with styled shift select -->
<div class="att-filters">
  <input type="date" id="dateSelect" onchange="onDateShiftChange()">
  <div class="shift-select-wrapper">
    <select id="shiftSelect" class="shift-select-styled" 
            onchange="onDateShiftChange()">
      <option value="">Loading…</option>
    </select>
  </div>
</div>

<!-- Floor badges display -->
<div class="floor-badges hidden" id="floorBadges"></div>

<!-- Multi-floor selection phase -->
<div id="setupView" style="display:none">
  <div class="setup-card">
    <h3>Select Your Floors</h3>
    <p>Choose one or more floors/areas you're supervising today</p>
    
    <!-- Location list rendered with checkboxes -->
    <div class="setup-loc-list" id="locationList">Loading locations…</div>
    
    <!-- Action bar with counter and buttons -->
    <div class="setup-action-bar">
      <div class="setup-action-count" id="setupActionCount">0 selected</div>
      <button class="setup-action-btn" onclick="clearFloorSelection()" 
              id="clearFloorsBtn" style="display:none">Clear</button>
      <button class="setup-action-btn primary" id="startRosterBtn" 
              onclick="createRosters()" disabled style="flex:2">
        Start Roster
      </button>
    </div>
  </div>
</div>
```

### 3. JavaScript Functions

```javascript
// Toggle floor selection (checkbox)
function toggleFloorSelection(locId, el) {
  if (selectedLocIds[locId]) {
    delete selectedLocIds[locId];
    el.classList.remove('selected');
    el.querySelector('.loc-checkbox').checked = false;
  } else {
    selectedLocIds[locId] = true;
    el.classList.add('selected');
    el.querySelector('.loc-checkbox').checked = true;
  }
  updateSetupActionBar();
}

// Clear all floor selections
function clearFloorSelection() {
  selectedLocIds = {};
  var items = document.querySelectorAll('.setup-loc-item');
  for (var i = 0; i < items.length; i++) {
    items[i].classList.remove('selected');
    var cb = items[i].querySelector('.loc-checkbox');
    if (cb) cb.checked = false;
  }
  updateSetupActionBar();
}

// Update setup action bar (counter and button states)
function updateSetupActionBar() {
  var count = Object.keys(selectedLocIds).length;
  $('setupActionCount').textContent = count + ' floor' + 
                                      (count !== 1 ? 's' : '') + ' selected';
  $('startRosterBtn').disabled = count === 0;
  $('clearFloorsBtn').style.display = count > 0 ? 'block' : 'none';
}

// Render location tree with checkboxes (multi-select)
function renderLocationTree(tree) {
  var el = $('locationList');
  if (!tree || !tree.length) {
    el.innerHTML = '<div>No locations found</div>';
    return;
  }
  var html = '';
  for (var i = 0; i < tree.length; i++) {
    var bldg = tree[i];
    html += '<div class="setup-loc-group">';
    html += '<div class="setup-loc-hdr">' + esc(bldg.name) + '</div>';
    if (bldg.children && bldg.children.length) {
      for (var j = 0; j < bldg.children.length; j++) {
        var floor = bldg.children[j];
        var isSelected = selectedLocIds[floor.id];
        html += '<div class="setup-loc-item' + 
                (isSelected ? ' selected' : '') + 
                '" onclick="toggleFloorSelection(\'' + 
                esc(escJs(floor.id)) + '\', this)">' +
                '<input type="checkbox" class="loc-checkbox" ' + 
                (isSelected ? 'checked' : '') + '>' +
                '<span class="setup-loc-name">' + esc(floor.name) + 
                '</span>' +
                (floor.children && floor.children.length ? 
                 '<span class="setup-loc-type">' + 
                 floor.children.length + ' rooms</span>' : '') +
                '</div>';
      }
    } else {
      var isSelected = selectedLocIds[bldg.id];
      html += '<div class="setup-loc-item' + 
              (isSelected ? ' selected' : '') + 
              '" onclick="toggleFloorSelection(\'' + 
              esc(escJs(bldg.id)) + '\', this)">' +
              '<input type="checkbox" class="loc-checkbox" ' + 
              (isSelected ? 'checked' : '') + '>' +
              '<span class="setup-loc-name">' + esc(bldg.name) + 
              '</span></div>';
    }
    html += '</div>';
  }
  el.innerHTML = html;
}

// Create rosters for multiple floors
async function createRosters() {
  var locIds = Object.keys(selectedLocIds);
  if (!locIds || !locIds.length) return;
  var date = $('dateSelect').value, shift = getShiftEnum();
  if (!date || !shift) { 
    App.toast('Select date and shift', 'error'); 
    return; 
  }

  var btn = $('startRosterBtn');
  btn.disabled = true; btn.textContent = 'Creating…';

  try {
    // Create roster for each selected floor
    var createdRosters = [];
    for (var li = 0; li < locIds.length; li++) {
      var locId = locIds[li];
      var res = await App.supFetch('/duty-roster', {
        method: 'POST', 
        body: JSON.stringify({ 
          date: date, 
          shift: shift, 
          locationId: locId 
        })
      });
      if (res && res.ok) {
        var rData = await res.json();
        if (!rData.error) createdRosters.push(rData);
      }
    }

    btn.disabled = false; btn.textContent = 'Start Roster';
    if (createdRosters.length === 0) {
      App.toast('Failed to create rosters', 'error');
      return;
    }

    // Load first roster and track all rosters
    currentRoster = createdRosters[0];
    currentRosterList = createdRosters;
    
    updateFloorBadges();

    if (createdRosters.length === 1) {
      await maybeAutoSelfCheckinAndPunch();
    }

    if (!currentRoster.workers || !currentRoster.workers.length) {
      showAttendView();
      openWorkerModal();
    } else {
      await loadAttendance();
    }
  } catch(e) {
    btn.disabled = false; btn.textContent = 'Start Roster';
    App.toast('Failed to create rosters', 'error');
  }
}

// Update floor badges display
function updateFloorBadges() {
  if (!currentRosterList || currentRosterList.length <= 1) {
    $('floorBadges').classList.add('hidden');
    return;
  }
  
  var html = '<span class="floor-badges-label">📍 Floors:</span>';
  for (var i = 0; i < currentRosterList.length; i++) {
    var r = currentRosterList[i];
    var locName = r.location ? r.location.name : 'Unknown';
    var isActive = currentRoster && currentRoster.id === r.id;
    html += '<div class="floor-badge' + (isActive ? ' active' : '') + 
            '" onclick="switchFloor(\'' + esc(escJs(r.id)) + '\')">' +
            (isActive ? '✓ ' : '') + esc(locName) + '</div>';
  }
  
  $('floorBadges').innerHTML = html;
  $('floorBadges').classList.remove('hidden');
}

// Switch to another floor's roster
async function switchFloor(rosterId) {
  if (!currentRosterList) return;
  for (var i = 0; i < currentRosterList.length; i++) {
    if (currentRosterList[i].id === rosterId) {
      var hasChanges = Object.keys(changes).length > 0;
      var hasPhotos = Object.keys(workerPhotos).length > 0;
      if (hasChanges || hasPhotos) {
        if (!(await App.confirmDialog(
            'You have unsaved changes. Switch floor anyway?'))) return;
        changes = {};
        workerPhotos = {};
      }
      currentRoster = currentRosterList[i];
      updateFloorBadges();
      await loadAttendance();
      return;
    }
  }
}
```

### 4. Variable Changes

```javascript
// OLD (removed):
var selectedLocId = '';           // Single floor tracking

// NEW (added):
var selectedLocIds = {};          // Multi-floor tracking (object)
var currentRosterList = [];       // All rosters for multi-floor
```

### 5. Modal Enhancements

```html
<!-- Worker Modal (Enhanced) -->
<div class="modal-overlay" id="workerModal">
  <div class="modal" style="max-width:480px;padding:0;
       display:flex;flex-direction:column;max-height:80dvh">
    <div style="padding:1rem 1rem .5rem;
         display:flex;justify-content:space-between;
         align-items:center;flex-shrink:0">
      <h2 class="modal-title" style="margin:0">Manage Workers</h2>
      <button class="btn btn-sm btn-ghost" 
              onclick="closeWorkerModal()" style="margin:0">✕</button>
    </div>
    <div style="padding:0 1rem .5rem;flex-shrink:0">
      <input type="text" class="ws-search" id="wsSearch" 
             placeholder="Search workers by name or ID…" 
             oninput="filterWorkerList()" autofocus>
      <div class="setup-action-count" id="wsCount" 
           style="margin-top:.35rem">0 selected</div>
    </div>
    <div class="ws-list" id="wsList" 
         style="flex:1;overflow-y:auto;padding:0 1rem;
                 margin-bottom:.5rem">Loading…</div>
    <div class="modal-actions" 
         style="padding:1rem;gap:.5rem;flex-shrink:0;
                 border-top:1px solid var(--border)">
      <button type="button" class="btn btn-outline" 
              onclick="closeWorkerModal()">Cancel</button>
      <button type="button" class="btn btn-primary" 
              id="wsSaveBtn" onclick="saveWorkers()">Save Workers</button>
    </div>
  </div>
</div>
```

---

## Key Changes Summary

### Variables (2 changed)
- `selectedLocId` → removed
- `selectedLocIds` → added (object for multi-select)
- `currentRosterList` → added (array of rosters)

### Functions (5 new)
- `toggleFloorSelection()` — Toggle checkboxes
- `clearFloorSelection()` — Clear all selections
- `updateSetupActionBar()` — Update counter/buttons
- `createRosters()` — Create multiple rosters
- `updateFloorBadges()` — Render badges
- `switchFloor()` — Switch between floors

### CSS (30+ new classes)
- `.shift-select-wrapper` — Styled select
- `.floor-badges` — Badge container
- `.floor-badge` — Individual badge
- `.setup-action-bar` — Action buttons
- `.setup-action-btn` — Button styling

### HTML (50+ new lines)
- Floor badges div
- Shift select wrapper
- Setup action bar
- Enhanced modals

---

## Implementation Checklist

- [x] CSS classes added
- [x] HTML structure updated
- [x] JavaScript functions created
- [x] Variables updated
- [x] Modals redesigned
- [x] Multi-floor logic implemented
- [x] Floor badges rendering
- [x] Floor switching logic
- [x] Backward compatibility maintained
- [x] Documentation complete

---

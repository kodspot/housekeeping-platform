# Supervisor UI: Before & After Comparison

## 1. Floor Selection Phase

### BEFORE (Single Floor)
```
┌─ Select Your Floor
├─ Choose the floor or area you're supervising today
├─
├─ 📷 Scan Attendance QR
├─ ─────── or select manually ───────
├─
├─ KLE Private Building
│  ○ SAGAR
│  ○ CAUVERY      ← Only 1 can be selected
│  ○ ANNEX
├─
└─ [Start Roster]  ← Button disabled until 1 selected
```

### AFTER (Multi-Floor)
```
┌─ Select Your Floors
├─ Choose one or more floors/areas you're supervising today
├─
├─ 📷 Scan Attendance QR
├─ ─────── or select manually ───────
├─
├─ KLE Private Building
│  ☑ SAGAR
│  ☑ CAUVERY     ← 2 floors selected!
│  ☐ ANNEX
├─
├─ [2 floors selected]  [Clear]  [Start Roster] ← Counter + actions
└─
```

---

## 2. Floor Visibility in Attendance View

### BEFORE
```
┌─────────────────────────────
│ Attendance
├─ Date: [22/04/2026]  Shift: [9AM-3PM]
├─ KLE Private Building → SAGAR
├─ 3 workers · 9AM to 3PM
├─ ...workers list...
```

### AFTER (Single Floor)
```
┌─────────────────────────────
│ Attendance
├─ Date: [22/04/2026]  Shift: [9AM-3PM]
├─ KLE Private Building → SAGAR
├─ 3 workers · 9AM to 3PM
├─ ...workers list...
```
*(Identical for single floor — backward compatible)*

### AFTER (Multi-Floor)
```
┌─────────────────────────────
│ Attendance
├─ Date: [22/04/2026]  Shift: [9AM-3PM]
├─ 📍 Floors: [✓ SAGAR] [CAUVERY] [ANNEX]  ← NEW: Floor badges
├─ KLE Private Building → SAGAR
├─ 3 workers · 9AM to 3PM
├─ ...workers list...
```

**Floor Badges:**
- Active floor: Teal background (#0ea5a4), white text, checkmark
- Inactive floors: White background, teal border, teal text
- Clicking badge → switches to that floor (with unsaved warning)

---

## 3. Shift Dropdown Design

### BEFORE
```
┌─────────────────────────────────────┐
│ Date: [22/04/2026] │ Shift: [▼]   │
├─────────────────────────────────────┤
  Plain HTML select, default browser styling
  Minimal visual appeal
```

### AFTER
```
┌─────────────────────────────────────┐
│ Date: [22/04/2026] │ Shift: ▼       │
├─────────────────────────────────────┤
  Styled wrapper with:
  - Consistent border (1px solid)
  - Primary surface background
  - Custom dropdown arrow (▼)
  - Proper padding and spacing
  - Design system colors
```

**CSS Properties:**
```css
.shift-select-styled {
  appearance: none;           /* Remove default styling */
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.5rem 0.6rem;
  padding-right: 2rem;        /* Space for arrow */
  cursor: pointer;
  font-size: 0.82rem;
}

.shift-select-wrapper::after {
  content: '▼';               /* Custom arrow */
  position: absolute;
  right: 0.6rem;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
}
```

---

## 4. Worker Modal Redesign

### BEFORE
```
┌─────────────────────────────┐
│ Manage Workers              │
├─────────────────────────────┤
│ [Search workers…]           │
│ 0 selected                  │
│                             │
│ ├─ ☑ Avatar Worker Name    │
│ │    EMP-001                │
│ ├─ ☐ Avatar Worker Name    │
│ │    EMP-002                │
│ ... (scrollable)            │
├─────────────────────────────┤
│ [Cancel] [Save Workers]     │
└─────────────────────────────┘
```

### AFTER
```
┌──────────────────────────────────┐
│ Manage Workers                ✕   │  ← Close button
├──────────────────────────────────┤
│ [Search workers by name or ID…] │  ← Better placeholder
│ 0 selected                       │
│                                  │
│ ├─ ☑ Avatar Worker Name        │
│ │    EMP-001                     │
│ ├─ ☐ Avatar Worker Name        │
│ │    EMP-002                     │
│ ... (flexible scrolling)         │
│                                  │
├──────────────────────────────────┤
│ [Cancel] [Save Workers]          │  ← Consistent gap
└──────────────────────────────────┘
```

**Improvements:**
- ✓ Added close button (✕) top-right
- ✓ Improved search placeholder
- ✓ Flexbox layout for better scrolling
- ✓ Better spacing (1rem padding, 0.5rem gap)
- ✓ Modal footer has border-top separator
- ✓ Responsive height (max-height: 80dvh)

---

## 5. Work Shift Modal

### BEFORE
```
┌─────────────────────────────┐
│ Assign Work Shift           │
├─────────────────────────────┤
│ Worker Name (Emp-123)       │
│                             │
│ [Plain select dropdown]     │
│                             │
├─────────────────────────────┤
│ [Cancel] [Save Shift]       │
└─────────────────────────────┘
```

### AFTER
```
┌─────────────────────────────┐
│ Assign Work Shift           │
├─────────────────────────────┤
│                             │
│ ┌─────────────────────────┐ │
│ │ Worker Name (Emp-123)   │ │  ← Highlighted box
│ │                         │ │     background: rgba(14,165,164,.08)
│ └─────────────────────────┘ │
│                             │
│ WORK SHIFT                  │  ← Uppercase label
│ [Shift Name ▼]              │     with custom arrow
│                             │
├─────────────────────────────┤
│ [Cancel] [Save Shift]       │
└─────────────────────────────┘
```

**Improvements:**
- ✓ Worker name in styled box (teal highlight)
- ✓ Label in uppercase (WORK SHIFT)
- ✓ Better spacing (0.75rem margins)
- ✓ Styled select with custom arrow
- ✓ Clear visual hierarchy

---

## 6. Attendance Correction Modal

### BEFORE
```
┌──────────────────────────────┐
│ Correct Wrong Worker         │
├──────────────────────────────┤
│ Selected: Worker A           │
│                              │
│ Correct Worker               │
│ [Select correct worker]      │
│                              │
│ Reason                       │
│ [Textarea for reason...]     │
│                              │
├──────────────────────────────┤
│ [Cancel] [Apply Correction]  │
└──────────────────────────────┘
```

### AFTER
```
┌──────────────────────────────┐
│ Correct Wrong Worker         │
├──────────────────────────────┤
│ ┌─ Selected: Worker A        │  ← Orange left border
│ │  (background: rgba(245,158,11,.08))
│ └─                            │
│                              │
│ CORRECT WORKER               │  ← Uppercase label
│ [Select correct worker ▼]    │
│                              │
│ REASON                       │  ← Uppercase label
│ [Textarea for reason...]     │
│                              │
├──────────────────────────────┤
│ [Cancel] [Apply Correction]  │
└──────────────────────────────┘
```

**Improvements:**
- ✓ Orange accent left border (3px solid #f59e0b)
- ✓ Highlighted background for "from" worker
- ✓ All labels uppercase (CORRECT WORKER, REASON)
- ✓ Better typography and spacing
- ✓ Consistent button layout

---

## 7. Setup Action Bar

### BEFORE
```
└─ [Start Roster]  ← Single button
```

### AFTER
```
└─ [2 floors selected]  [Clear]  [Start Roster]
   ↑                    ↑        ↑
   Counter shows        Clear    Primary action
   selection            button   (right-aligned)
```

**Features:**
- Selection counter: "X floors selected"
- Clear button: only visible when selections > 0
- Start Roster button: disabled until selections > 0
- Proper flex layout: counter takes flex:1, buttons flex:2

---

## 8. Color Scheme & Visual Hierarchy

### Design System Colors Used:
```
Primary (Active):      #0EA5A4 (teal)
Surface (Backgrounds): var(--surface)
Border:                var(--border)
Text Muted:            var(--text-muted)
```

### Modal Styling Hierarchy:
```
1. Modal Title          — Bold, larger font (0.9rem+)
2. Section Labels       — Uppercase, smaller (0.72rem), muted
3. Input Fields         — Standard surface background
4. Helper Text          — Even smaller (0.65-0.68rem), muted
5. Action Buttons       — Bold, primary/outline buttons
6. Accents              — Orange for warnings, teal for active
```

---

## 9. Responsive Behavior

### Mobile (320px - 480px)
```
All elements stack vertically
Dropdowns work with native mobile select
Modals use max-height: 80dvh (scrollable)
Badges wrap to multiple lines if needed
Buttons remain touch-friendly (44px min)
```

### Tablet/Desktop (640px+)
```
Filter bar uses flexbox (date + shift side-by-side)
Floor badges display inline with wrapping
Modals centered with max-width constraints
All interactions smooth and responsive
```

---

## 10. Summary of Changes

| Component | Before | After | Improvement |
|-----------|--------|-------|-------------|
| Floor Selection | Radio (1 only) | Checkbox (2+) | Multi-floor support |
| Floor Display | None | Badges | Visual visibility |
| Shift Dropdown | Default HTML | Styled wrapper | Design consistency |
| Worker Modal | Basic | Enhanced layout | Better UX |
| Shift Modal | Plain | Highlighted | Clear hierarchy |
| Correction Modal | Minimal | Orange accent | Visual feedback |
| Selection Counter | None | Dynamic | Better UX |
| Close Button | None | Added | Improved UX |

---

## Backward Compatibility

✅ **Fully backward compatible**
- Single floor selection still works exactly as before
- No data schema changes
- No API changes required (yet)
- Multi-floor is opt-in feature
- All styling is CSS-only (no breaking changes)

---

## Next Phase (Optional)

If multi-floor backend support is needed:

1. **Roster Creation:** 
   - Currently: POST `/duty-roster` once
   - Updated: POST `/duty-roster` multiple times (parallel)

2. **Attendance Submission:**
   - Currently: Submit one roster's attendance
   - Updated: Submit multiple rosters' attendance (or iterate)

3. **Data Storage:**
   - Currently: One roster per supervisor per shift
   - Updated: Multiple rosters per supervisor per shift

---

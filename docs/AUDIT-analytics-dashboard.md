# Deep Audit: Analytics & Dashboard Pages

**Scope:** 5 frontend HTML files + backend analytics routes + shared `app.js` utilities  
**Date:** June 2025  
**Type:** Read-only research audit (no code changes)

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Shared Infrastructure (app.js)](#2-shared-infrastructure-appjs)
3. [File-by-File Audit](#3-file-by-file-audit)
   - [admin-analytics.html](#31-admin-analyticshtml)
   - [admin-dashboard.html](#32-admin-dashboardhtml)
   - [admin-attendance.html](#33-admin-attendancehtml)
   - [admin-cleaning.html](#34-admin-cleaninghtml)
   - [admin-tickets.html](#35-admin-ticketshtml)
4. [Backend: analytics.js Routes](#4-backend-analyticsjs-routes)
5. [Cross-Cutting Findings](#5-cross-cutting-findings)
6. [Risk Matrix](#6-risk-matrix)
7. [Recommendations](#7-recommendations)

---

## 1. Executive Summary

| Area | Verdict | Notes |
|------|---------|-------|
| Chart Library | ✅ No external dependency | All CSS/HTML custom bar charts — no Chart.js/D3/CDN risk |
| Chart Init (empty/zero/null) | ✅ Well-handled | Empty states + `Math.max(…, 1)` guards everywhere |
| Data Fetching | ✅ Solid | JWT auth headers auto-injected, 3x retry, 401→redirect, 429 backoff |
| Date Range Filtering | ✅ Good | Backend validates format + from≤to; frontend validates custom range |
| Calculations (÷0) | ⚠️ 1 minor gap | `EVENING` shift completion not emitted by backend but frontend handles it |
| XSS | ✅ Strong | `App.esc()` (textContent-based) used consistently; one safe edge case in AI chat |
| Loading States | ✅ Comprehensive | Skeleton placeholders for all async sections |
| Empty States | ✅ Comprehensive | Custom "no data" messages per section with icons |
| Responsive Design | ✅ Good | Media queries at 1024/768/480px; horizontal scroll for heatmap/tables |
| Memory Leaks | ✅ Well-managed | Generation counters prevent stale renders; no chart instances to destroy |

**Overall: Production-ready with minor observations, no critical issues.**

---

## 2. Shared Infrastructure (app.js)

### 2.1 `App.esc()` — XSS Escaping

```js
function esc(s) {
  if (!s) return '';
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}
```

**Verdict: ✅ Secure.** Uses the browser's own `textContent → innerHTML` round-trip, which correctly escapes `<`, `>`, `&`, `"` etc. This is the gold-standard approach for HTML entity escaping without a library.

### 2.2 `App.apiFetch()` — Auth + Error Handling

```
apiFetch(path, opts)
  → injects Authorization: Bearer <token>
  → injects Content-Type: application/json (skipped for FormData)
  → injects X-Org-Id header for super-admin org switching
  → retry loop: up to 3 attempts
  → 401 → clears all tokens, redirects to login
  → 429 → reads retryAfter, waits (capped at 30s), retries
  → network error → exponential backoff (1s, 2s), then toast
```

**Verdict: ✅ Solid error handling.** Auth injection, token cleanup on 401, rate-limit awareness, and retry with backoff are all correct.

**One observation:** On fetch failure after 3 retries, the function throws the last error. Callers that don't `try/catch` could have unhandled promise rejections. However, all 5 audited pages wrap calls in `try/catch` or use `.then()` chains.

### 2.3 `App.apiFetchJson()` — JSON Convenience

Checks `Content-Type: application/json` header before parsing. Returns `null` if response is not JSON. **Correct.**

### 2.4 `App.imgUrl()` — Image URLs with Auth

Appends `?token=<jwt>` to image URLs starting with `/images/`. This passes the JWT as a query parameter for image proxy auth.

**Security note:** JWT in URL query strings means it can appear in server logs, browser history, and Referer headers. However, for an internal admin panel serving cleaning photos via a proxy, this is an acceptable trade-off. The images are already behind auth and the token has a limited lifetime.

---

## 3. File-by-File Audit

---

### 3.1 admin-analytics.html

**~1100 lines | Full analytics page with period selector, charts, heatmap, tables, image gallery**

#### 3.1.1 Chart Library
- **No external chart library.** All visualizations are custom CSS/HTML:
  - Trend chart: Flexbox bar chart with `height: <pct>%` on `div` elements
  - Shift breakdown: Horizontal progress bars
  - Shift completion rates: Circular-style progress cards
  - Shift stacked trend: Multi-color stacked bars
  - Heatmap: CSS Grid with color-coded cells
- **Benefit:** No CDN dependency, no version conflicts, no `chart.destroy()` needed.

#### 3.1.2 Chart Initialization (empty/zero/null)
| Section | Empty/Zero Guard | Code Pattern |
|---------|-----------------|--------------|
| Trend chart | ✅ | `if (!trend \|\| !trend.length) → "No data"` |
| Shift breakdown | ✅ | `if (total === 0) → "No cleaning records"` |
| Shift completion | ✅ | `if (!sc) → "No data"`, `if (!hasAny) → "No scheduled rounds"` |
| Shift stacked trend | ✅ | `if (!st \|\| !st.length) → "No data"` |
| Heatmap | ✅ | `if (!locs.length) → "No matching rooms"` |
| Location breakdown | ✅ | `if (!locs.length) → "No data"` |
| Ticket stats | ✅ | `if (total === 0) → "No tickets"` |
| Worker perf | ✅ | `if (!workers.length) → "No data"` |
| Supervisor perf | ✅ | `if (!sups.length) → "No data"` |
| Image gallery | ✅ | `if (!records.length) → "No cleaning images"` |

**Zero-value bar heights:** `Math.max(max, 1)` used as denominator everywhere. ✅ No division by zero.

#### 3.1.3 Data Fetching
| Endpoint | Auth | Error Handling |
|----------|------|----------------|
| `/analytics/report?from=X&to=Y` | ✅ via `App.apiFetch` | ✅ `try/catch` + generation counter staleness check |
| `/analytics/room-heatmap?from=X&to=Y` | ✅ | ✅ `try/catch` + `showAnError()` fallback |
| `/analytics/cleaning-images?date=X&shift=Y` | ✅ | ✅ `try/catch` + generation counter |

**Generation counters (`_hmGen`, `_anImgGen`):** Incremented on each new request. On response, checks if the current generation matches. If not, discards the stale response. **Correctly prevents race conditions from rapid period changes.**

#### 3.1.4 Date Range Filtering
- Period selector: today / yesterday / this week / last 7 days / this month / last 30 days / this year / custom
- Custom date validation: checks both `from` and `to` are filled, and `from <= to`
- Date helper functions: `todayStr()`, `yesterdayStr()`, `weekStartStr()`, `monthStartStr()`, `yearStartStr()` all compute correctly in local browser timezone
- Backend also validates: format regex `^\d{4}-\d{2}-\d{2}$` + `from <= to` + NaN check

**Edge case: timezone mismatch.** Frontend computes dates in browser's local timezone. Backend converts to IST. If a user is in a timezone far from IST, "today" could differ by ±1 day. For an India-focused deployment, this is acceptable but worth documenting.

#### 3.1.5 Calculations (÷0)
| Calculation | Guard |
|-------------|-------|
| Trend bar height | `Math.max(max, 1)` ✅ |
| Shift bar width | `total` checked > 0 before rendering ✅ |
| Shift completion rate | Backend: `required > 0` check ✅; Frontend: `rate !== null` check ✅ |
| Location completion rate | Backend: `expectedTotal > 0` check ✅; `rate` is `null` if no schedule ✅ |
| Worker flagged rate | Backend: `records > 0` check ✅ |
| Change percent | Backend: `prevCount > 0 ? ... : (current > 0 ? 100 : 0)` ✅ |
| Avg per day | Backend: `daysInPeriod > 0` (always ≥1 via `Math.max`) ✅ |

**No division-by-zero risks found.**

#### 3.1.6 XSS
- All user data rendered via `App.esc()`: location names, worker names, supervisor names, ticket titles, notes
- Image gallery: `esc()` used for location names, supervisor names, worker names, notes
- Lightbox: Image URLs come from API (server-controlled), not user input
- Heatmap cells: location names escaped, tooltip text escaped
- `innerHTML` usage: Always with escaped content or static HTML structure

**No XSS vulnerabilities found.**

#### 3.1.7 Loading States
- **Full skeleton on init:** `showAllSkeletons()` renders skeleton placeholders for summary cards, all chart sections, heatmap, location table, ticket stats, worker/supervisor tables, image gallery
- **Section-specific skeletons:** `App.showSkeleton('hmBody')`, `App.showSkeletonRows(...)` for individual section refreshes
- **Button loading states:** Not applicable (no form submissions)

**Verdict: ✅ Comprehensive.**

#### 3.1.8 Empty States
Every section has a dedicated empty state message (see 3.1.2 table). Icons and helpful text are included. The image gallery originally showed a retention notice; since 2026-12-05 photos are kept and any past day can be opened.

**Verdict: ✅ Comprehensive.**

#### 3.1.9 Responsive Design
- **Media queries:** `@media (max-width: 1024px)`, `768px`, `480px`
- **Summary cards:** Grid → stack at narrow widths
- **Heatmap:** Horizontal scroll container (`overflow-x: auto`) with `min-width` on grid
- **Location table:** Capped at 100 rows with "showing first 100" notice, horizontal scroll
- **Worker/supervisor tables:** Row limit with "top N" display
- **Lightbox:** Full-screen overlay, works on mobile

**Verdict: ✅ Good responsive handling.**

#### 3.1.10 Memory Leaks
- **No chart instances** to destroy (CSS-only charts)
- **Generation counters** prevent stale async operations from writing to DOM
- **Lightbox:** Keyboard event listeners properly scoped (added on open, removed on close pattern not needed — single global listener)
- **No `setInterval`** on this page (data loads on demand)
- **Trend aggregation:** When period > 60 days, data is aggregated to weekly buckets — prevents DOM from having hundreds of bars

**Verdict: ✅ No memory leak risks.**

---

### 3.2 admin-dashboard.html

**~1400 lines | Main admin dashboard with KPIs, room status, trend chart, AI chat, auto-refresh**

#### 3.2.1 Chart Library
- **No external chart library.** Cleaning trend (7-day) uses CSS flexbox bar chart.
- Room status board uses CSS Grid with color-coded cards.

#### 3.2.2 Chart Initialization (empty/zero/null)
| Section | Guard |
|---------|-------|
| KPI cards | ✅ `d.totalRecords`, `d.avgPerDay` with fallback to `0` |
| Shift progress | ✅ `if (!data \|\| data.required === 0) continue;` |
| Room status | ✅ `if (!rooms.length) → "No rooms found"` |
| Cleaning trend | ✅ `if (!trend.length) → "No cleaning data yet"` |
| Overdue | ✅ `if (!overdue.length) → "All caught up! No overdue cleanings."` |
| Active tickets | ✅ `if (!tickets.length) → "No open tickets"` |
| Worker perf | ✅ `if (!workers.length) → "No worker data yet"` |
| Problem locations | ✅ `if (!locs.length) → "No problem locations detected"` |
| Image gallery | ✅ `if (!records.length) → "No images for this date"` |

#### 3.2.3 Data Fetching
| Endpoint | Auth | Error Handling |
|----------|------|----------------|
| `/analytics/dashboard` | ✅ | ✅ `try/catch`, `showAnError` per section |
| `/analytics/room-status?date=X&shift=Y` | ✅ | ✅ `try/catch` + generation counter `_rsGen` |
| `/analytics/cleaning-trend?days=7` | ✅ | ✅ `try/catch` |
| `/analytics/overdue` | ✅ | ✅ `try/catch` |
| `/tickets?status=OPEN,IN_PROGRESS&limit=10` | ✅ | ✅ `try/catch` |
| `/analytics/workers` | ✅ | ✅ `try/catch` |
| `/analytics/problem-locations?days=7` | ✅ | ✅ `try/catch` |
| `/analytics/cleaning-images?date=X` | ✅ | ✅ `try/catch` + generation counter |
| `/ai/status` | ✅ | ✅ `try/catch` |
| `/ai/chat` | ✅ | ✅ `try/catch` + streaming with `ReadableStream` |
| `/ai/suggestions` | ✅ | ✅ `try/catch` |
| `/analytics/room/:id/history?days=14` | ✅ | ✅ `try/catch` |

#### 3.2.4 Date Range Filtering
- Dashboard is primarily "now" focused — no user-selectable date range for KPIs
- Room status board: date picker + shift filter, defaults to today
- Image gallery: 7-day tab selector (today through 6 days ago)
- Cleaning trend: Fixed 7-day window

**Verdict: ✅ Appropriate for dashboard use case.**

#### 3.2.5 Calculations (÷0)
| Calculation | Guard |
|-------------|-------|
| Shift progress `done / required * 100` | ✅ `required === 0 → continue` (skips the shift) |
| KPI change percentages | ✅ Backend guards: `prevCount > 0` check |
| Worker score | No division — additive formula |
| Room status percentages | Frontend: `total > 0` guard on summary bar |

**One observation in shift progress:**
```js
if (!data || data.required === 0) continue;
```
This correctly skips shifts where required=0. But the `Math.round(data.done / data.required * 100)` line sits after this check, so it's safe.

**No division-by-zero risks found.**

#### 3.2.6 XSS
- `App.esc()` used for: location names, supervisor names, worker names, ticket titles, room names, parent names
- Room drill-down modal: all data escaped
- **AI chat widget (detailed analysis):**
  - User messages: `esc(text)` applied ✅
  - Bot messages: `esc(text)` applied first, then regex transforms for markdown formatting:
    - `**bold**` → `<strong>bold</strong>`
    - `### Header` → `<div class="ai-h3">Header</div>`
    - `` `code` `` → `<code>code</code>`
    - `- bullet` → `<div class="ai-li">…</div>`
  - **This is safe** because `esc()` converts `<script>` → `&lt;script&gt;` before the regex runs. The regex only adds structural HTML tags around already-escaped text.
- QR code in room detail: `el.innerHTML = svg` where SVG comes from server's `/qr/` endpoint (server-generated, not user data). ✅ Safe.

**No XSS vulnerabilities found.**

#### 3.2.7 Loading States
- **Full init skeleton:** `initSkeletons()` populates every section with skeleton loaders on page load
- Section-specific: `App.showSkeletonCards(...)`, `App.showSkeleton(...)`, `App.showSkeletonRows(...)`
- Room drill-down modal: "Loading…" placeholder on open
- AI chat: Typing indicator with animated dots

**Verdict: ✅ Comprehensive.**

#### 3.2.8 Empty States
Every section has custom empty state with appropriate icon and actionable text:
- Overdue: "✨ All caught up!" 
- Tickets: "No open tickets — Looking good!"
- Workers: "No worker data yet"
- Problem locations: "No problem locations detected"
- Images: "No images for this date"

**Verdict: ✅ Comprehensive.**

#### 3.2.9 Responsive Design
- **CSS Grid layout:** 3-column → 2-column → 1-column
- **Media queries:** `1200px`, `900px`, `600px`
- **Room status grid:** Responsive card sizes
- **Shift progress bar:** Wraps at narrow widths
- **AI chat widget:** Fixed-position overlay, full-width on mobile
- **Tables:** Horizontal scroll

**Verdict: ✅ Good responsive handling.**

#### 3.2.10 Memory Leaks
- **Auto-refresh:** `setInterval` every 5 minutes — **persists for page lifetime, acceptable for SPA-like admin dashboard**
- **Visibility API:** `document.addEventListener('visibilitychange', ...)` pauses refresh when tab hidden, resumes when visible. ✅ Correct.
- **Generation counter (`_rsGen`):** Prevents stale room-status renders ✅
- **Image gallery generation counter (`_dImgGen`):** Prevents stale image renders ✅
- **AI chat:** Uses `ReadableStream` reader. Reader is properly consumed in the `while(true)` loop and `reader.cancel()` is called if the element is removed. ✅
- **Event listeners:** Keyboard listeners for room detail modal, lightbox — added once, reused. No leak.

**One observation:** The `setInterval` for auto-refresh and the `visibilitychange` listener are never cleared. Since this is a full-page dashboard (no SPA routing), this is fine — they naturally die with the page.

**Verdict: ✅ No memory leak risks.**

---

### 3.3 admin-attendance.html

**~900 lines | Attendance with Daily View, Report, and Settings tabs**

#### 3.3.1 Chart Library
**No charts.** This page uses purely tabular data with CSS progress bars for attendance percentages. No chart library needed.

#### 3.3.2 Chart Initialization (empty/zero/null)
- Progress bars: `Math.max(pct, 8) + '%'` ensures minimum visual width ✅
- `pct` calculation: `present / total * 100` only when `total > 0` — ✅ guarded
- Payable days: Safe integer arithmetic (addition of days) — no division

#### 3.3.3 Data Fetching
| Endpoint | Auth | Error Handling |
|----------|------|----------------|
| `/attendance/today` | ✅ | ✅ `try/catch` |
| `/attendance?date=X&shift=Y&locationId=Z` | ✅ | ✅ `try/catch` |
| `/attendance/floors` | ✅ | ✅ `try/catch` |
| `/attendance/report?from=X&to=Y` | ✅ | ✅ `try/catch` |
| `/attendance/report/pdf?from=X&to=Y&...` | ✅ | ✅ `try/catch` + blob download + `URL.revokeObjectURL` after 5s |
| `/attendance/report/csv?from=X&to=Y&...` | ✅ | ✅ `try/catch` + blob download + `URL.revokeObjectURL` after 5s |
| `/shift-config` | ✅ | ✅ `try/catch` |

**PDF/CSV download:** Proper blob URL lifecycle — `createObjectURL` for download, `revokeObjectURL` after 5s timeout. ✅

#### 3.3.4 Date Range Filtering
- Daily view: defaults to today, date picker with shift and location filters
- Report view: defaults to last 7 days, `from` and `to` date pickers
- Shift auto-detection: Based on current browser time vs shift configs
- Validation: `if (!from || !to) → toast error` before PDF/CSV download

**Edge case:** No `from <= to` validation on report date range in frontend. Backend may handle this, but frontend doesn't prevent it. **Low risk** — swapped dates would return empty results, not errors.

#### 3.3.5 Calculations (÷0)
| Calculation | Guard |
|-------------|-------|
| Attendance percentage | `total > 0` check before `present / total * 100` ✅ |
| Progress bar width | `Math.max(pct, 8)` ensures minimum visual width ✅ |
| Payable days | Pure addition: `present + halfDay*0.5 + sundays + holidays + halfHolidays*0.5` — no division ✅ |

**No division-by-zero risks found.**

#### 3.3.6 XSS
- Worker/supervisor names: `esc()` applied ✅
- Employee IDs: `esc()` applied ✅
- Fraud flag tooltips: `esc()` applied ✅
- Photo overlay: `onclick` handler uses escaped strings with quote replacement: `esc(name).replace(/'/g, '\\\'')` ✅
- Holiday names: `esc()` applied ✅
- Shift settings: All generated from code constants (MORNING, AFTERNOON, etc.) — not user data ✅

**No XSS vulnerabilities found.**

#### 3.3.7 Loading States
- Daily view: "Loading…" text in table body on init
- Report view: No explicit skeleton (table stays empty until loaded)
- Settings: Shift grid populated asynchronously — no skeleton

**Minor gap:** Report tab doesn't show a skeleton or loading indicator when generating a report. The user sees the old data or empty table until the new data loads. **Low impact** — the report generation is fast for typical data sizes.

#### 3.3.8 Empty States
- Daily view: "No attendance records for this date" ✅
- Report view: "No data found for this period" ✅
- Worker/supervisor sections: "No workers" / "No supervisors" ✅
- Holidays list: "No holidays configured" ✅

**Verdict: ✅ Comprehensive.**

#### 3.3.9 Responsive Design
- **Attendance table:** Full-width with horizontal scroll on mobile
- **Report table:** Horizontal scroll
- **Settings cards:** Grid layout that wraps
- **Tabs:** Horizontal scroll for tab bar on narrow screens
- **PDF/CSV buttons:** Stack vertically on mobile

**Verdict: ✅ Good responsive handling.**

#### 3.3.10 Memory Leaks
- No `setInterval` or polling
- No chart instances
- Photo overlay: inline onclick handlers (no accumulated listeners)
- `URL.revokeObjectURL` called for PDF/CSV blob URLs ✅

**Verdict: ✅ No memory leak risks.**

---

### 3.4 admin-cleaning.html

**~700 lines | Cleaning records with filtering, pagination, detail view, flagging**

#### 3.4.1 Chart Library
**No charts.** Tabular data with status badges. No chart library needed.

#### 3.4.2 Chart Initialization (empty/zero/null)
N/A — no charts. Pagination handles zero results correctly (shows empty state).

#### 3.4.3 Data Fetching
| Endpoint | Auth | Error Handling |
|----------|------|----------------|
| `/cleaning-records?page=X&limit=25&...` | ✅ | ✅ `try/catch`, shows error row |
| `/cleaning-records/:id` | ✅ | ✅ `try/catch` with toast error |
| `/cleaning-records/:id/flag` | ✅ | ✅ `try/catch` with toast on error, toast on success |
| `/cleaning-records/export` | ✅ | ✅ `try/catch` with blob download |
| `/locations?active=true` | ✅ | ✅ `try/catch` |
| `/supervisors?limit=200&active=true` | ✅ | ✅ `try/catch` |
| `/cleaning-settings` | ✅ | ✅ `try/catch` |
| `/shift-config` | ✅ | ✅ `try/catch` |

- **Debounced search:** 300ms debounce on text input to avoid excessive API calls ✅
- **CSV export:** Uses proper blob download with `revokeObjectURL` ✅

#### 3.4.4 Date Range Filtering
- Date filters: `from` and `to` date pickers, passed as query params
- No frontend `from <= to` validation — backend would return appropriate results regardless
- Filter reset button clears all filters including dates

**No significant edge cases.**

#### 3.4.5 Calculations (÷0)
No client-side calculations involving division. All data is pre-computed server-side.

#### 3.4.6 XSS
- Location names: `esc()` ✅
- Supervisor names: `esc()` ✅
- Worker names: `esc()` ✅
- Notes: `esc()` ✅
- Record IDs in `onclick`: UUIDs only, but still passed through `esc()` ✅
- Flag reason: Input from prompt dialog, sent to server via JSON body — not rendered unescaped
- Detail modal: All fields escaped ✅
- Image lightbox: Image URL from server (controlled), caption text escaped ✅

**No XSS vulnerabilities found.**

#### 3.4.7 Loading States
- Initial load: "Loading…" text in table body
- Page navigation: No intermediate loading state — table content replaced immediately
- Detail modal: "Loading…" placeholder shown on open, replaced when data arrives
- Settings modal: Content loaded on open

**Minor gap:** When paginating or filtering, the table doesn't show a loading indicator. The old data stays visible until replaced. **Low impact** for 25 records per page.

#### 3.4.8 Empty States
- No records: "No records match your filters" with search term display ✅
- Detail modal errors: Toast notification ✅

#### 3.4.9 Responsive Design
- **Table → Card layout:** At ≤640px, table rows become cards with `data-label` attributes for field names
- **Filter bar:** Wraps at narrow widths
- **Detail modal:** Full-screen on mobile
- **Image gallery in detail:** Grid with responsive column count

**Verdict: ✅ Good responsive handling.**

#### 3.4.10 Memory Leaks
- No intervals or polling
- No chart instances
- `URL.revokeObjectURL` for CSV export ✅
- Detail modal: Content replaced on each open (no accumulated DOM)
- Lightbox: Global event handler pattern (not accumulated)

**Verdict: ✅ No memory leak risks.**

---

### 3.5 admin-tickets.html

**~800+ lines | Ticket CRUD with filtering, real-time polling, alerts**

#### 3.5.1 Chart Library
**No charts.** Stats cards with counts and a pager. No chart library needed.

#### 3.5.2 Chart Initialization (empty/zero/null)
- Stats cards: Display `0` when no tickets — ✅
- Pagination: `if (totalPages === 0)` handled ✅

#### 3.5.3 Data Fetching
| Endpoint | Auth | Error Handling |
|----------|------|----------------|
| `/tickets?...filters` | ✅ | ✅ `try/catch` |
| `/tickets/:id` (GET) | ✅ | ✅ `try/catch` |
| `/tickets` (POST — create) | ✅ (FormData) | ✅ `try/catch`, validates required fields |
| `/tickets/:id` (PUT — edit) | ✅ | ✅ `try/catch` |
| `/tickets/poll-check` | ✅ | ✅ `try/catch` in polling loop |
| `/locations/tree?active=true` | ✅ | ✅ `try/catch` |
| `/supervisors?limit=200` | ✅ | ✅ `try/catch` |

- **Photo upload validation:** 5MB limit, allowed types: jpeg/png/webp ✅
- **URL parameter:** Auto-opens ticket from `?ticket=ID` (from notification click). URL is cleaned with `history.replaceState` ✅

#### 3.5.4 Date Range Filtering
No date range filtering on tickets list (tickets are filtered by status/priority/location).

#### 3.5.5 Calculations (÷0)
No client-side division calculations. Stats are counts only.

#### 3.5.6 XSS
- Ticket titles: `esc()` ✅
- Descriptions: `esc()` ✅
- Location names: `esc()` ✅
- Supervisor names: `esc()` ✅
- Alert overlay: `esc()` for new ticket details ✅
- Detail modal: All fields escaped ✅
- Resolution notes: `esc()` ✅
- Guest review text: `esc()` ✅
- Image lightbox: Server-controlled URLs ✅

**No XSS vulnerabilities found.**

#### 3.5.7 Loading States
- Initial load: "Loading…" in table body
- Detail modal: "Loading ticket…" placeholder ✅
- Create/Edit forms: Button disabled + "Creating…" / "Saving…" text ✅

#### 3.5.8 Empty States
- No tickets: "No tickets match your filters" ✅
- Stats cards: Show `0` with appropriate styling ✅

#### 3.5.9 Responsive Design
- **Table → Card layout:** At narrow widths, responsive card format
- **Modal dialogs:** Full-screen on mobile
- **Filter bar:** Wraps
- **Stats cards:** Grid → wrap

**Verdict: ✅ Good responsive handling.**

#### 3.5.10 Memory Leaks
- **Adaptive polling:** Three tiers:
  - Active: 10s (`setInterval`)
  - Idle (after 2min inactivity): 30s
  - Hidden tab: 60s
  - Correctly uses `clearInterval` + `setInterval` on speed change ✅
- **Full list refresh:** `setInterval` every 60s — persists for page lifetime, acceptable
- **Alert queue:** `_alertQueue` array, processed one at a time. Alerts auto-dismiss after 5s ✅
- **Audio chime:** Uses shared `AudioContext` from `app.js` — single instance, no leak
- **Event listeners:** `visibilitychange`, `click/touchstart/scroll/keydown` for idle detection — added once with `{ passive: true }` ✅
- **Idle timer:** `setTimeout` cleared and reset on activity ✅

**One observation:** The alert chime timer (`_alertTimer`) uses `setTimeout` which is properly cleared before setting new ones. The alert overlay has a dismiss handler. Both are clean.

**Verdict: ✅ No memory leak risks.**

---

## 4. Backend: analytics.js Routes

**~1500 lines | 12 route handlers | Fastify + Prisma on PostgreSQL**

### 4.1 Authentication & Authorization
All routes are wrapped with:
```js
{ preHandler: [fastify.authenticateJWT, fastify.requireRole('ADMIN')] }
```
✅ No routes are unprotected. ADMIN role required for all analytics.

### 4.2 Input Validation

| Route | Validation |
|-------|-----------|
| `/analytics/dashboard` | None needed (no params) ✅ |
| `/analytics/cleaning-trend` | `days` clamped to `Math.min(parseInt(days) \|\| 7, 90)` ✅ |
| `/analytics/workers` | Optional `from`/`to` — safe Prisma date filter ✅ |
| `/analytics/locations` | Optional `from`/`to` — safe Prisma date filter ✅ |
| `/analytics/supervisors` | Optional `from`/`to` — safe Prisma date filter ✅ |
| `/analytics/overdue` | Optional `date` — defaults to IST today ✅ |
| `/analytics/problem-locations` | `days` clamped to max 90 ✅ |
| `/analytics/room-status` | Date regex `^\d{4}-\d{2}-\d{2}$` + shift enum validation ✅ |
| `/analytics/report` | Date regex + `from <= to` check + NaN check ✅ |
| `/analytics/room-heatmap` | Date regex + `from <= to` + max 90 days ✅ |
| `/analytics/room/:id/history` | `days` clamped to max 90, location org ownership verified ✅ |
| `/analytics/cleaning-images` | Date regex + 7-day cutoff + shift enum ✅ |

**SQL Injection:** All queries use Prisma's parameterized queries or tagged template literals (`prisma.$queryRaw\`...\``). ✅ Safe.

**One observation on `/analytics/overdue`:** The `date` parameter is not validated with a regex like other endpoints. It's used as `date || istToday()` and then passed to `istDayStart()`. If a malformed date string is passed, `istDayStart` would produce an `Invalid Date`, but the code doesn't check for NaN. The query would likely return no results. **Low risk** — no crash, no injection.

### 4.3 Division-by-Zero Guards

| Calculation | Guard |
|-------------|-------|
| `changePercent` | `prevCleaningCount > 0 ? ... : (totalRecords > 0 ? 100 : 0)` ✅ |
| `flaggedRate` | `totalRecords > 0` ✅ |
| `avgPerDay` | `daysInPeriod > 0` (always ≥1 via `Math.max`) ✅ |
| `locationBreakdown.completionRate` | `expectedTotal > 0` ✅ |
| `overallCompletionRate` | `totalExpected > 0` ✅ |
| `avgResolutionHours` | `resolvedCount > 0` ✅ |
| `shiftCompletion.rate` | `required > 0` ✅ |
| `workerFlaggedRate` | `records > 0` ✅ |
| `heatmap score` | `scheduled.length > 0` ✅ |

**No division-by-zero risks found in backend.**

### 4.4 Performance Observations

| Pattern | Assessment |
|---------|-----------|
| Parallel queries with `Promise.all` | ✅ Used in `/analytics/report` (9 parallel queries), `/analytics/problem-locations` (3 parallel) |
| In-memory aggregation | ✅ Results are aggregated in JS after bulk DB queries rather than N+1 pattern |
| Query selectivity | ✅ All queries filter by `orgId` and use `select` to limit returned columns |
| Location table capping | Not server-enforced — frontend caps at 100 rows. Could be large for orgs with many locations |
| `problem-locations` today overdue | Makes an additional `shiftConfig` + `cleaningRecord` query for today — could be merged with the 3 parallel queries |
| Heatmap 90-day limit | ✅ Prevents unbounded date ranges |
| Image gallery 200-record limit | ✅ `take: 200` prevents unbounded results |
| `/analytics/cleaning-trend` raw SQL | Uses `AT TIME ZONE 'Asia/Kolkata'` — correct for IST grouping. Parameterized via tagged template ✅ |

### 4.5 IST Timezone Handling

The backend has dedicated IST helper functions:
- `istNow()` — current time in IST
- `istToday()` — today's date string in IST
- `istDayStart(dateStr)` — start of day in IST (00:00:00 IST → UTC)
- `istDayEnd(dateStr)` — end of day in IST (23:59:59.999 IST → UTC)
- `istHourMin()` — current hour×60+min in IST

All date range queries use `istDayStart`/`istDayEnd` for correct IST day boundaries. **Consistent and correct.**

### 4.6 EVENING Shift Observation

The backend `shiftCompletion` in `/analytics/report` initializes data for `EVENING`:
```js
shiftCompletionData = { MORNING: ..., AFTERNOON: ..., EVENING: ..., NIGHT: ..., GENERAL: ... }
```
But the returned object only includes MORNING, AFTERNOON, NIGHT, and GENERAL:
```js
shiftCompletion: {
  MORNING: ..., AFTERNOON: ..., NIGHT: ..., GENERAL: ...
}
```
**EVENING is computed but not returned.** The frontend `admin-analytics.html` only renders shifts present in the response, so this doesn't cause errors. But if an org uses EVENING shifts, their completion data won't appear in the analytics report. **Medium observation — potential missing feature, not a bug.**

### 4.7 Previous Period Comparison

The `/analytics/report` endpoint computes a "previous period" for trend comparison:
```js
const prevDuration = Math.max(periodMs, 86400000); // at least 1 day
const prevEnd = new Date(periodStart.getTime() - 1);
const prevStartDate = new Date(prevEnd.getTime() - prevDuration + 1);
```

**Correct:** For a single day (e.g., today), the previous period is yesterday. For a 7-day range, the previous period is the 7 days before that. The `- 1` millisecond ensures no overlap. ✅

---

## 5. Cross-Cutting Findings

### 5.1 Findings Summary

| ID | Severity | Area | Finding |
|----|----------|------|---------|
| F1 | ℹ️ Info | Backend | EVENING shift completion computed but not returned in `/analytics/report` |
| F2 | ℹ️ Info | Backend | `/analytics/overdue` doesn't regex-validate the `date` parameter |
| F3 | ℹ️ Info | Frontend | Attendance report tab has no loading indicator during data fetch |
| F4 | ℹ️ Info | Frontend | Cleaning records page: no loading indicator during pagination |
| F5 | ℹ️ Info | Timezone | Frontend uses browser local time for date computation; backend uses IST |
| F6 | ℹ️ Info | Security | `imgUrl()` passes JWT as query parameter for image proxy |
| F7 | ℹ️ Info | Frontend | No `from <= to` validation on attendance report date range (frontend) |
| F8 | ✅ Positive | All | Consistent use of `App.esc()` across all 5 pages — zero XSS vectors found |
| F9 | ✅ Positive | All | Generation counter pattern prevents stale render races |
| F10 | ✅ Positive | Backend | All analytics routes require `ADMIN` role via middleware |
| F11 | ✅ Positive | Backend | All Prisma queries are parameterized — zero SQL injection vectors |
| F12 | ✅ Positive | Backend | Comprehensive input validation on all major endpoints |

### 5.2 Patterns Observed Across All Pages

**Consistent patterns (good):**
- `App.esc()` for all user-supplied data in `innerHTML`
- `App.apiFetch()` for all API calls (auth injected)
- `try/catch` around every `async` data fetch
- `App.toast()` for error feedback to users
- Button disable + text change during async operations
- Skeleton/loading states on initial page load

**Patterns absent but acceptable:**
- No client-side retry on non-429/non-network errors (server errors are shown as toasts)
- No optimistic UI updates (always waits for server confirmation)
- No request cancellation (AbortController) — generation counters serve same purpose

---

## 6. Risk Matrix

| Risk | Likelihood | Impact | Mitigation Status |
|------|-----------|--------|-------------------|
| XSS via innerHTML | Very Low | High | ✅ Fully mitigated by App.esc() |
| SQL Injection | Very Low | Critical | ✅ Fully mitigated by Prisma parameterized queries |
| Division by zero (client) | Very Low | Low | ✅ Guarded in all identified paths |
| Division by zero (server) | Very Low | Medium | ✅ Guarded in all identified paths |
| Stale data render (race condition) | Low | Low | ✅ Mitigated by generation counters |
| Memory leaks (long-running) | Very Low | Low | ✅ No chart instances; intervals are page-scoped |
| Timezone mismatch | Low | Low | ⚠️ Documented; acceptable for India-centric deployment |
| Unvalidated date in `/overdue` | Very Low | Very Low | ⚠️ Would return empty results, no crash |
| Missing EVENING shift analytics | Low | Low | ⚠️ Data computed but not returned |

---

## 7. Recommendations

### Priority 1 — Quick Fixes (Low effort)

1. **Return EVENING shift completion** in `/analytics/report` response:
   ```js
   shiftCompletion: {
     MORNING: ..., AFTERNOON: ..., EVENING: ..., NIGHT: ..., GENERAL: ...
   }
   ```

2. **Add date regex validation** to `/analytics/overdue`:
   ```js
   const dateRe = /^\d{4}-\d{2}-\d{2}$/;
   if (date && !dateRe.test(date)) return reply.code(400).send({ error: 'Invalid date format.' });
   ```

### Priority 2 — Nice-to-Have (Medium effort)

3. **Add `from <= to` validation** on attendance report frontend before fetching.

4. **Add loading indicator** for attendance report and cleaning records pagination.

### Priority 3 — Future Considerations

5. **AbortController** for page navigation within SPA-like pages (currently handled by generation counters, which is sufficient).

6. **Server-side pagination limit** for location breakdown in analytics report (currently unlimited; frontend caps at 100 display rows).

---

*End of audit. All 5 HTML files and backend analytics routes reviewed against the 10-point checklist.*

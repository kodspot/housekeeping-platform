# Improvements list (code quality, speed, UI, operations), 4 Dec 2026

How this was made:
- 4 read-only reviews: server code, pages and speed, UI design, deployment.
- Measurements taken by me (sizes, counts, `npm audit`, response headers from dev and production, one rate-limit test on dev).
- ✔ = re-checked by me.
- Nothing was changed. Bugs are in BUGS.md; this file only covers making the code better without changing what it does.

**The rule for every item:** same behaviour, same API paths, same data.
- Some "duplicate" code is not truly identical, and those differences ARE bugs in BUGS.md (for example the completion % copies, R2/R4/R5).
- Merging copies that differ is a bug fix. It goes in its own release, after you decide.

---

## Overall verdict

| Area | Production level? | Short reason |
|---|---|---|
| Security basics | **Mostly yes** | Good: login checks, encrypted personal data, secrets kept out of logs, safe SQL, hardened container. But S1, S2, S11 and S12 in BUGS.md must be fixed. |
| Server code structure | **Partly** | It works, but the big files have grown too large and the same logic is copied in many places. The date bugs and completion bugs come from these copies. |
| Tests | **No, for the important parts** | ~60 unit tests check plumbing. There are no tests for completion %, cleaning rules, payroll maths, ticket status, or one hospital touching another's data. |
| Pages and speed | **Light, but wasteful** | Code is small (a supervisor page is 9–27 KB). But photos go up at full size, every page is downloaded again on each tap, and cache settings conflict. |
| UI design system | **Exists, mostly bypassed** | A real design file with colour variables exists. But 950 colours are typed by hand in pages, so changing a colour does NOT change it everywhere. |
| Deploy and operations | **Partly** | Good: health checks, automatic rollback, dev environment. Missing: database backups you control, alerts when the site is down, tests before production deploys. Node 20 is past its end of life. |

Keeping plain HTML + vanilla JS with no build step is the right choice for weak networks. None of these items need React or Next.js.

---

## 0. Safety net first (do this before any clean-up)

- **0.1 Lock in today's behaviour with tests.**
  - What to add:
    - A list of all API paths saved to a file, so a refactor can't remove one by accident.
    - "Golden" tests that save today's answers for the main screens and compare after every change: attendance list/report/CSV, dashboard, overdue, room status, heatmap, analytics report, NABH, Employee 360.
    - Tests where hospital B tries to change hospital A's data and must get "not found".
    - Run the unit tests in India time (CI runs them in UTC today, production runs in India time).
  - Effort M · Risk none (tests only).
- **0.2 Screen safety net on the phone journey.** — *Done 2026-12-05 (Step 3): per-screen API record, KB down/up, screenshots, console-error and failed-request checks, data budgets, a slow-3G test.* Extend `e2e/tests/supervisor-phone.spec.js` with:
  - a record of which API calls each screen makes;
  - screenshots per screen;
  - a data budget per screen;
  - a fail on any browser console error;
  - one slow-3G run.
  - Effort S–M.
- **0.3 Code checker (ESLint, warn-only at first) plus `.editorconfig`.** — *Done 2026-12-05 (Step 3): 291 warnings at the start (54 swallowed errors, 60 audit writes outside the helper, 50 hand-made India-time sums, 43 long functions, 74 unused variables).* Rules aimed at the real problems found:
  - errors swallowed by `.catch(() => {})` (54 places);
  - log calls that lose the error;
  - India-date helpers written outside one shared file;
  - audit-log writes outside the helper;
  - functions over 150 lines.
  - No mass reformatting, which would hide history.
  - Effort S · Risk none.
- **0.4 The database and `schema.prisma` do not fully match (found 2026-12-07).**
  - After applying every migration to an empty database, `prisma migrate diff` against `schema.prisma` still lists 39 lines of differences (mostly foreign-key definitions, e.g. DutyRoster's). They were there before the settings work; the new tables match exactly.
  - Risk: `prisma migrate dev` would write a migration that drops and re-adds those constraints. Today only `migrate deploy` runs, so nothing changes by itself.
  - Fix: read the diff line by line, then one add-only migration (or a schema correction) so the two match. Never run `migrate dev` against dev or production until then.
  - Effort S–M · Risk low if reviewed.
- **0.5 The old-phone test can count an upload twice when the PC is overloaded (found 2026-12-07).**
  - Once in five full runs (PC at about 1 GB free memory), the outbox retried after a failed first attempt and the test added both uploads to its size and time budget (1770 KB, 35 s). The retry is correct and the server saved one record. Not reproduced in 4 later runs.
  - Fix: measure the size of one upload (the successful attempt) and report the number of attempts, so a retry shows clearly instead of looking like bigger photos.
  - Effort S.
- **0.6 Hospital-wall test, part 2: GET paths with ids in the query test nothing (found 2026-12-07).**
  - `hospital-wall-references.int.test.js` fills the whole path, query included, with hospital B's own ids, so `GET /api/cleaning-records?locationId=:room` and `GET /api/tickets?locationId=:room` never send hospital A's room. The file's comment says the query gets A's ids.
  - Fix: fill the query part with the referenced hospital's ids (bodyRefs), then check those two paths still pass. Test change only.
  - Effort S.

## B. Server code

- **B1 ✔ 20 error logs throw away the actual error.** — *Done 2026-12-05 (Step 2): the 10 that remained after the photo-job removal now log a safe reason (`safeErrorMessage`).*
  - Example: `logger.error('[cleanup] Scheduled cleanup failed:', err.message)` writes only the first text and drops the reason. Tested: it prints just `"msg":"[cleanup] Scheduled cleanup failed:"`.
  - Places: index.js:146, 161; lib/prisma.js:23; lib/r2.js:39; locations.js:655; superadmin.js:182; 14 in services/cleanup.js.
  - Fix: `logger.error({ err }, 'message')`. Only the log text changes.
  - Effort S · Risk low.
- **B2 Audit-log writes are done three different ways.**
  - 15 use the helper.
  - 37 run after the main save and can turn a successful save into an error screen if the audit write fails (e.g. workers.js:157-169).
  - 23 drop failures silently (time-punch.js, work-shifts.js, leave.js, auth.js).
  - Fix: route all of them through lib/audit.js, keeping exactly the same stored rows.
  - Effort M · Risk low.
- **B3 Some swallowed errors hide real failures.** The ones to log first:
  - The AI turns database errors into "0" answers (ai.js:1199, 1313, 1344, 1764, 2066).
  - Five sections of the org PDF go blank silently (reports.js:652-729).
  - A data write hidden inside a GET request (attendance.js:3014).
  - Ten handlers send their own 5xx, so no alert is raised (reports.js:968, 988, 1033; nabh.js:300; ai.js:2373, 2386, 2527, 2535; public.js:1333; superadmin.js:1240, which also shows the internal error text to the user).
  - Step 1: add logging only. Removing the fallbacks comes later, as its own decision.
  - Effort S–M.
- **B4 ✔ One shared date file, `src/lib/dates.js`.**
  - The India-date helpers are re-typed in 4–8 files, and "today" is worked out in three different ways (offset maths, `getISTDateStr`, server local time).
  - Counts: `'T00:00:00Z'` ×80, `'T00:00:00+05:30'` ×22, `86400000` ×33.
  - This is the root of the date bug family.
  - Replace only the copies that behave identically. The others are bug fixes.
  - Effort M · Risk medium (one file per change).
- **B5 Shared cleaning-rules and completion modules.**
  - The round times are read in 11 places, the default round times are copied 6 times (and one copy already differs: analytics.js:826 vs cleaning.js:61), and "required vs done" is calculated in 13 places.
  - Move them to `services/shift-config.js` (this also fixes the cache problem in C2) and `services/completion.js`.
  - Also the right place for the "vacant room" feature later.
  - Effort M–L.
  - **Part 1 done 2026-12-06:** the default round times live once in `services/round-times.js` (5 copies replaced; Problem Locations keeps its own General 6–23 on purpose until R2 is decided). All saved answers unchanged.
  - Found while mapping: the 13 "required vs done" copies are not the same calculation (weekly rooms, records vs rounds, when a round is due: R2, R4, R5). Merging them changes numbers, so that is bug fixing, not clean-up. `services/completion.js` is built with the vacant-room feature, where every site needs the same cleaned/vacant lookup anyway. C2 is a separate fix.
- **B6 The monthly attendance report is built 3 times** (screen, CSV, PDF).
  - The same date checks appear 5 times and the payable-days formula 4 times (attendance.js:1942-2031, 2137-2215, 2305-2425, 2846). The PDF drawing sits inside a 666-line handler.
  - Fix: one `services/attendance-report.js`, with the PDF drawing moved to `src/pdf/`.
  - Copy the good pattern already in employee360.js:496-523 and nabh.js.
  - Effort L · Risk medium.
- **B7 Photo upload and form-field parsing are copied in 7–9 places.**
  - Only the cleaning page accepts HEIC, and the multipart path skips validation (bug S12).
  - Fix: one `lib/upload.js`, keeping each screen's current rules.
  - Effort M.
- **B8 The supervisor's linked staff record is created in 4 different places** (supervisors.js ×2, superadmin.js, attendance.js inside a GET).
  - Fix: one shared function. Adding a transaction and encryption is a bug fix (A22, S5).
  - Effort S–M.
- **B9 Helpers send replies directly, and there are no error classes.**
  - Fix: a 10-line `HttpError` so the logic can move out of route files. Move the page-serving code out of errors.js.
  - Effort S.
- **B10 ai.js (2,707 lines) is a second copy of analytics.**
  - Six data functions duplicate the dashboard, overdue, problem-location, room-status and trend endpoints. The Vertex login code is written twice.
  - Fix: split it into providers / data / routes.
  - Effort L.
- **B11 Data access.**
  - The audit-log filter dropdowns load every audit row (audit-logs.js:82-101). Use `groupBy` instead: same output.
  - Bulk punch-out can run about 1,600 database queries one after another (time-punch.js:124-133). Pass the hospital settings in once.
  - Indexes are otherwise fine.
  - Effort S–M.
- **B12 Limits and checks are scattered.**
  - 9 hand-written page/limit readers: `?limit=abc` gives a server error.
  - Silent row caps (10000, 5000, 500, 300).
  - Date-range limits differ between 366, 400 and none.
  - 48 inline role checks, 20 of which treat the super admin differently.
  - Fix: one constants file, one `parsePage`, one `isAdmin`, keeping today's values.
  - Effort S.
- **B13 Dead code and misleading files.** — *Partly done 2026-12-05 (Step 2): the seven April 2026 docs and `tmp/diffs/` removed; PROJECT_KNOWLEDGE_BASE.md corrected about tests. Unused routes, the start-up QR migration and unused helpers wait for their module (route removal is the owner's decision).*
  - 30+ API routes that no screen calls (all 13 leave routes, `/analytics/supervisors`, `/duty-roster/bulk`…).
  - A one-time QR migration that still runs on every start.
    - Seen in tests 2026-12-05: it rewrites every room QR code that is not capitals and digits, in every hospital, each time the location routes load (locations.js:29-47). Test data now uses the app's format.
  - Unused helpers.
  - `tmp/diffs/` tracked in git.
  - Seven root .md files from April 2026 that describe old screens. PROJECT_KNOWLEDGE_BASE.md tells AI there are no tests.
  - Fix: delete or archive them (route removal is your decision).
  - Effort S.

## F. Pages and speed (weak networks)

What a supervisor phone downloads today (measured, compressed):
- About 180 KB on the first visit before any data.
- Every later tap downloads the whole page again: about 10–27 KB per page, about 1.2 MB a day of identical pages for a busy supervisor.
- Photos are 2–5 MB each, up to 5 per room.

- **F1 ✔ Shrink photos on the phone before upload.** — *Cleaning photos done 2026-12-06 (js/photo-shrink.js, the attendance method: 1280 px, one at a time, canvas freed, original kept on any failure). Test: two 4.5 MB camera photos upload as 1.06 MB. QR complaint, nursing report and ticket-resolve photos done the same day (4.5 MB → 530 KB in the test). Left: the guest's rejection photo (review.html, one photo, no browser test yet) and the admin's desktop ticket form.*
  - The cleaning page sends the camera file as-is, up to 20 MB (supervisor-clean.html:590). The server only keeps an 800 px copy anyway.
  - A ready-made shrink function already exists for selfies (supervisor-attendance.html:1692-1730). Reuse it at 1280 px.
  - Expected: about 3 MB becomes about 200 KB per photo. Fewer time-outs and fewer lost "queued" submissions (D2).
  - Same API, same stored image.
  - Effort S–M · Risk low · **Biggest single win.**
- **F2 ✔ Conflicting cache instructions on CSS and JS.**
  - Production sends two headers on app.js and design-system.css: `Cache-Control: public, max-age=86400` (from Caddy) AND `public, max-age=0` (from the app).
  - Browsers may follow either one, so files can be re-checked on every page.
  - Fix: set caching in one place.
  - Effort S.
- **F3 ✔ Pages are sent as "never store"** (`no-cache, no-store, must-revalidate`).
  - Change it to `no-cache`. The browser still checks every time (so no stale pages), but an unchanged page comes back as a 0.3 KB "not modified" instead of the full page. The back button also becomes instant.
  - Effort S · Risk low.
- **F4 ✔ Automatic file versions instead of hand-typed `?v=` numbers.**
  - The numbers have already drifted: app.js v23 / v21 / v19, CSS v17 / v16, qr-card v19 / v17. The service-worker cache name is at `v91`.
  - Fix: a small script at deploy time stamps each file's version automatically. Then CSS and JS can be cached for a year safely.
  - Effort M.
- **F5 ✔ gzip only, no brotli.**
  - Measured brotli savings:
    - jsQR: 46 → 26 KB
    - app.js: 16 → 13 KB
    - CSS: 13 → 11 KB
    - supervisor-attendance: 27 → 22 KB
  - Fix: pre-compress at build time (no new package) and add zstd/gzip in Caddy.
  - Effort S–M.
- **F6 Load the QR scanning library (46 KB) only when the phone has no built-in scanner.** Today it blocks the page before anything works.
  - Effort S.
- **F7 Icons can lose about 200 KB with identical pixels** (for example the 512 px icon: 157 KB → 51 KB).
  - Effort S · Risk none.
- **F8 Quieter polling.**
  - Today:
    - The ticket page makes about 540 requests an hour.
    - The bell and ticket list refresh even when the page is hidden.
    - Background refreshes retry 4 times and show "Network error" toasts again and again when offline.
    - The dashboard reloads 8 APIs on every tab focus.
  - Fix: skip while hidden, use quiet background refreshes, and refresh on focus at most once a minute.
  - Effort S.
- **F9 Two service workers per phone, each storing its own files**, including admin-only files and versions no page uses.
  - Fix: keep one service worker with a generated file list. Test it on dev for a few days, since a bad service worker sticks on phones.
  - Effort M · Risk medium.
- **F10 Shared helpers in app.js** to replace copy-pasted code: the India "today" (9 copies), time formatters (6 copies, two different meanings), pager (×5), lightbox (×5), debounce (×5), QR scanner (×2), and a `busy(button)` helper so buttons always come back after an error.
  - Effort S each.
- **F11 Move page scripts into cached files, and replace the 411 inline `onclick="…"` handlers with `data-action` attributes.**
  - Benefits:
    - Pages get cached.
    - It removes the whole class of bug S1.
    - It allows a strict security policy later (CSP without `unsafe-inline`).
  - Do it one page at a time, supervisor pages first. admin-locations.html already uses this pattern.
  - Effort L overall.
- **F12 One way of handling errors.**
  - Today there are two fetch helpers that behave differently, 169 raw `res.json()` calls, 62 empty catch blocks, and no time-out (a submit can sit on "Submitting…" forever).
  - Fix: `App.readError` plus time-outs.
  - Effort M.
- **F13 Accessibility basics on phone pages.**
  - Toasts aren't announced to screen readers, and dialogs aren't marked as dialogs.
  - Unlabelled inputs on the scan and clean pages.
  - The photo-remove button is 18 px (should be at least 44 px).
  - Text smaller than .7rem in many places.
  - Do these inside each page's F11 change.
  - Effort S–M.
- **F14 Admin quick wins.**
  - Drop the two Google Fonts links (qr-card.js already loads its fonts when needed).
  - Load jsPDF only when the PDF button is clicked.
  - Call `/auth/me` once instead of twice.
  - Remove the light-to-dark flash on first visit.
  - Effort S.

## U. UI design system

**Answer to "do we have fixed design templates?":** Yes, partly.
- `public/css/design-system.css` is a real design system: 55 colour/size variables and about 40 ready components (buttons, badges, tables, modals, toasts, top bar).
- 28 of 32 pages load it.
- But pages mostly don't follow it, so changing a colour in one place does NOT change it everywhere.

Proof (✔ measured):
- **950 hand-typed colours** in pages and JS (164 different ones), **954 inline styles** and **2,950 lines** of page-specific CSS sit on top of the design file.
- The brand teal `#0EA5A4` is hand-typed about 113 times (including its rgba forms), compared with 211 uses of `var(--primary)`. About 35% of the teal would stay old if you changed it.
- **Several versions of the same colour:**
  - Reds: `#E11D48` (design system), `#EF4444` ×64 and `#DC2626` ×18.
  - Greens: two success greens, and three brand greens (`#0EA5A4`, `#0F766E`, `#1A7F64`).
  - Greys: two grey families.
- **Ready components are ignored:**
  - The design system's stat tile is used on 0 pages, while 8 pages each made their own.
  - 15 pages re-style buttons.
  - The "red/amber/green by score" rule is copied 8 times.
- **Accessibility:** white text on the main teal button has 3.03:1 contrast, and the guideline asks for 4.5:1. The light grey text is 2.56:1.
- There's no rulebook, preview page or automatic check, so people and AI copy from the nearest page and the drift keeps growing.

**Recommended approach for this no-build stack (production level, same look first):**
- **U1 Keep ONE CSS file.**
  - Splitting it means more downloads and more version numbers.
  - Re-order it into labelled sections: Tokens → Base → Components → Utilities → Responsive.
  - Effort S.
- **U2 Colour layers inside that file.**
  - Palette: today's exact colours with names, for example `--red-500: #EF4444`.
  - Meanings point at the palette, for example `--status-clean: var(--success)`.
  - Module colours become variables, for example `--mod-hk`.
  - Transparent versions, for example `rgba(var(--primary-rgb), .12)`.
  - Then the brand colour is about 5 variables in one place.
  - Effort S.
- **U3 A one-page `DESIGN.md` plus a repo `CLAUDE.md` saying "for UI work, read DESIGN.md first".**
  - Rules: never type colours by hand; which classes to use for buttons, badges, tables, empty states and stat tiles; the spacing scale; the 5 screen-size breakpoints; what each status colour means; how to add a component.
  - This is what makes AI follow the design reliably.
  - Effort S.
- **U4 A hidden style-guide page, `/design.html`.** It shows every colour and component with its class name, and the colour list is read live from the CSS so it never goes stale. One screenshot test then covers the whole design system.
  - Effort S–M.
- **U5 An automatic check in the existing `npm test`.** — *First part done 2026-12-25: test/css-variables-defined.test.js fails when a CSS variable is used (without a fallback) and never defined; test/shared-file-versions.test.js already keeps `?v=` in step.* It fails when:
  - a variable is used but never defined (this would have caught bug U1);
  - pages use different `?v=` versions;
  - a file gains more hand-typed colours than its saved count. That count can only go down, so the migration can never slide back.
  - Effort S.
- **U6 Page-by-page clean-up, one page per change, biggest first** (admin-dashboard 149 colours, admin-analytics 91, admin-locations 79…).
  - Replace a hand-typed colour only with a variable of exactly the same value. About 30% can be replaced today, and about 78% after adding about 40 named palette colours.
  - Proof of no visible change: a Playwright test that compares every element's computed colours, sizes and spacing before and after, plus a few screenshots made on the Linux CI machine.
  - Watch for:
    - The spacing variables shrink on small phones, so don't swap spacing blindly.
    - On supervisor pages, the neutral colours follow dark mode.
    - Ship new variables before pages use them, or phones with a cached CSS show wrong colours.
  - Effort M.
- **U7 Merge copy-pasted components (same look).** The mobile card-table (5 pages), button overrides (4–5 pages), the bottom-sheet modal (2 pages), and a few utility classes for the most common inline styles.
  - Effort M.
- **U8 Later, as your visible design decisions:**
  - one red, one green, one brand green;
  - contrast fixes;
  - a type scale (46 font sizes down to about 7);
  - one stat tile, badge and empty state;
  - clear purple meanings.
  - Effort L.
- **U9 Unlocked by U2 and U6:**
  - **Per-hospital brand colour and logo (white-label):** about 5 variables set from the hospital's settings before the page paints.
  - **Dark mode for admin pages:** about 15 extra values.
  - Effort M each.

## O. Deployment and operations

- **O1 No database backup you control.** — *Dropped 2026-12-05 by the owner: GCP snapshots and backups inside the VM are enough.* — *2026-12-25 (master audit M1, the only Critical finding): the "backups inside the VM" now exist and are tested. infrastructure/backup-db.sh (nightly pg_dump, checked readable, 14 kept, alert on failure) and infrastructure/restore-db.sh check (restores into a scratch database and compares every table); both tested against real PostgreSQL 15 in CI (infrastructure/test-backup-restore.sh). The dev deploy installs the schedule; production only after the owner's OK at the release. Copies off the server wait for the owner's bucket. Runbook: docs/backup-and-restore.md.*
  - Only GCP disk snapshots (2–3 days) exist. Those restore the whole disk, can't restore one hospital, and have never been test-restored.
  - Add:
    - a nightly `pg_dump` to an S3 Mumbai bucket (write-only key, 35-day expiry, costs cents);
    - a weekly automatic restore test with a Telegram OK/FAIL message.
  - Keep `DATA_ENCRYPTION_KEY`, `JWT_SECRET` and `COOKIE_SECRET` in a password manager too. Without the key, the encrypted Aadhaar in any backup is unreadable.
  - Effort M.
- **O2 A failed database migration takes the site down, and rollback probably can't recover.** — *Done 2026-12-05 (Step 2): migrations run in a one-off container before the app is replaced; a failure leaves the running app untouched. Proven on dev; active on production from the final release.*
  - The migration runs inside the new container after the old one has stopped (Dockerfile:47, deploy.yml:253). The rollback image also runs migrations, and Prisma refuses to start after a failed one.
  - Fix: back up the database, then run the migration as a separate step while the old container keeps serving. Stop the deploy if it fails.
  - Effort M.
- **O3 Production deploys run no tests** (deploy.yml has no test step; dev does). — *Done 2026-12-05 (Step 2): deploy.yml runs ci.yml first; active from the final release.*
  - Add the same test gate that dev has.
  - Effort S.
- **O4 Nobody is told when the site is down.** The alerts live inside the app, so they go quiet when it's down.
  - Add a free external uptime check on `/api/health`, with an SSL-expiry alert, to Telegram or email.
  - Effort S · Cost 0.
- **O5 Caddyfile changes probably never reach the running Caddy** (a single file is mounted and Caddy is never reloaded). — *Done 2026-12-06: both deploys compare the repo Caddyfile with the running one (sha256) and recreate Caddy only when they differ.*
  - Check on the VM: `docker exec housekeeping-caddy cat /etc/caddy/Caddyfile | diff - infrastructure/Caddyfile`.
  - Then mount the folder and reload on deploy.
  - Needed before the S11 fix can take effect.
  - Effort S.
- **O15 Nothing stopped a failing pull request from being merged.** — *Done 2026-12-24 (owner's yes): GitHub branch protection on `dev` and `main` requires the checks `api-tests`, `e2e` and `infrastructure`, also for admins; `main` changes only through a pull request; no force-push, no branch deletion.* Found when PR #106 was merged with a failing check; dev's deploy test gate caught it.
- **O14 A docs-only merge right after code merges leaves dev on older code (found 2026-12-24).** — *Done 2026-12-25: both deploy scripts fetch and check out the run's own commit (`DEPLOY_SHA`), so merges close together each deploy in turn; test case 8 in infrastructure/test-deploy-script.sh.* The deploy takes the branch's newest commit on the server and then refuses to continue if that is not the commit the run was started for. Docs-only merges start no deploy. So when several code PRs are merged and a docs-only PR last, every queued run fails the check and nothing deploys until someone starts a deploy by hand ("Deploy to Dev" → Run workflow). Fix: check out the run's own commit on the server instead of the branch head, in both deploy scripts, with the deploy-script tests updated. Not urgent for production (a release is one merge).
- **O16 Calls to the photo bucket had no time-out (found 2026-12-24, master audit).** A bucket that accepts the connection but never answers held each request, and its photo in memory, open for ever. — *Done 2026-12-25: 5 s to connect and 30 s for the bucket's answer to start (retried 3 times), lib/r2.js; a photo streaming to a phone is never cut off. Test: test/storage-timeout.test.js.*
- **O17 A wrong DATA_ENCRYPTION_KEY would go unnoticed (found 2026-12-24, master audit).** After a server move or a mistyped setting, Aadhaar numbers show as scrambled text and saving a record encrypts that text again (recoverable only with the right key). — *Done 2026-12-25: at start the app decrypts one stored value and, on a mismatch, logs an error and sends the usual alert (it still starts). services/encryption-key-check.js; test/integration/encryption-key-check.int.test.js. Keep the key in the password manager and carry it in every server move.*
- **O6 Each deploy gives users about 10–20 seconds of errors.** — *Done 2026-12-25: Caddy keeps trying the app for up to 30 s (`lb_try_duration`) while a deploy restarts it, so requests wait instead of failing (requests that already reached the app are not retried). CI now also checks the Caddyfile with the real Caddy image (`caddy validate`). Test: test/caddy-config.test.js.*
  - Caddy can hold requests until the new app is ready (`lb_try_duration 30s`).
  - Effort S.
- **O7 A stuck app is never restarted, and shutdown may not be graceful.** — *Shutdown part done 2026-12-25: `exec node index.js` in the Dockerfile, so the stop signal reaches the app's graceful shutdown (test/container-start.test.js). The watchdog for a stuck app is still open.*
  - Fixes: `exec node index.js` in the start command, plus a small watchdog that restarts after 3 failed `/live` checks.
  - Effort S.
- **O8 Memory limits are tight** (app 400 MB, killed twice on 19 Oct) while about 2.9 GB of RAM sits unused.
  - Raise the app and database to 768 MB each at a quiet hour, and cap the database and Caddy log sizes.
  - Effort S.
- **O9 CI budget guard.** — *Done 2026-12-05 (Step 2): time limits on every job, ping.yml removed, docs-only merges skip the dev deploy.* No time limits were set, so a hung job can bill 6 hours (about a quarter of the $12 budget). `ping.yml` does nothing.
  - Add `timeout-minutes` and delete `ping.yml`.
  - Effort S.
- **O10 Production logs only show warnings.** — *Done 2026-12-05 (Step 2): `LOG_LEVEL` setting; background jobs log at info even in production; the deploy snapshot counts 5xx from "request failed" lines (`errors_5xx`).* That hides whether photo clean-up and guest-data anonymisation ran, and the deploy's "5xx count" looks for a line that production never writes, so it is always 0.
  - Fix: a `LOG_LEVEL` setting and the correct pattern.
  - Effort S.
- **O11 Docker image and build.** Duplicate copy steps, an unneeded `chown -R`, `--no-cache` on every build, and database/Caddy images that never get patch updates.
  - Effort S.
- **O12 Settings hygiene.**
  - Check the VM's SSH key properly on deploy.
  - Move non-secret settings (`RATE_LIMIT_*`, `DB_NAME`) out of secrets. That is why the logs mask "5" and "housekeeping".
  - Store the database password once, not twice.
  - Require `APP_URL` in production.
  - Effort S.
- **O13 Background jobs run inside the web app.** Fine today, but they would run twice if you ever run two copies. Add a lock before scaling.
  - Effort S.

## D. Dependencies

- **D1 ✔ `npm audit`: 15 known vulnerabilities (4 critical, 11 high) in production packages.** — *Step 1 done 2026-12-05: `npm audit fix` took it from 17 to 10 (critical 4 → 1); the rest need the breaking upgrades in step 2 below.*
  - Internet-facing ones:
    - proxy-addr (client IP)
    - @fastify/busboy (uploads)
    - sharp 0.33 (processes photos from anonymous visitors; libvips CVEs)
    - fastify 4
    - @fastify/static
  - Step 1: `npm audit fix` (non-breaking fixes) → dev → tests.
  - Step 2: Node 22 (Node 20 reached end of life in April 2026), sharp 0.34, bcrypt 6, nodemailer 7.
    *Done 2026-12-24 on dev: Node 22 (server image and CI) and sharp 0.35.6. Left: bcrypt 6, nodemailer, Fastify 5, zod 4.*
  - Step 3, a separate project: Fastify 5.
  - Turn on Dependabot alerts (free).
  - Effort S → M → L.

## Owner ideas, 29 Dec 2026 (not started)

- **N1. Optional profile photo** for admins and supervisors (owner's issue 7b). Needs a new optional
  field on the user, an upload with the existing image checks, private storage through `/api/images/*`,
  hospital-wall tests and a keeping rule for a personal photo. Small value today; needs the owner's
  separate approval before any work.
- **N2. Grouped header menu** (owner's issue 7, option B): the 12 admin links grouped as Dashboard,
  Analytics, Cleaning, Tickets, Attendance, People, Setup and Records. A mock-up goes to the owner
  first; nothing is built before he approves it.

## What is already good (keep it)

- **Login and sessions:**
  - Old logins stop after a password change.
  - A database outage returns "try again" instead of logging people out.
  - Keys are compared in constant time.
- **Secrets and data protection:**
  - Secrets are stripped from logs (tested).
  - Aadhaar and other personal data are encrypted, and production refuses to start without the key.
  - Only safe SQL is used.
- **Container and proxy:** the container runs as non-root on a read-only filesystem, the app is reachable only through Caddy, and HSTS plus security headers are set.
- **Operations:**
  - Separate "alive" and "ready" health checks.
  - Automatic rollback on deploy (tested in CI).
  - Alerts are rate-limited and redacted.
  - Guest data is anonymised after 180 days.
- **Dev setup:** a dev environment that mirrors production, with dev deploys gated on tests.
- **Phone pages:**
  - Pages are genuinely light.
  - Selfies are already shrunk on the phone.
  - Requests are retried safely: never a POST, and Retry-After is respected.
- **Good patterns to copy:** worker-performance.js, report-activity.js and employee360's `/days` show the right way: logic in a service, tested, with short route handlers. qr-card.js keeps its print colours in one named table.

## Suggested order

1. **This week (small, safe):**
   - test gate on production deploys (O3)
   - uptime monitor (O4)
   - CI time limits (O9)
   - copy the 3 keys to a password manager (O1)
   - the VM checks (O5, O7)
   - `npm audit fix` on dev (D1 step 1)
   - icons (F7)
   - log calls (B1)
2. **Safety net:** 0.1, 0.2, 0.3.
3. **Speed:** F1 photo shrinking, F2 and F3 cache headers, F6 QR library, F8 polling, then F4 automatic versions, F5 brotli, F9 service worker.
4. **Backups and safe migrations:** O1, O2.
5. **Design system:** U1–U5 (rules, style page, check), then U6–U7 page by page.
6. **Server clean-up, one shared module at a time:** B4 dates → B5 rounds/completion (together with the vacant-room feature and R2/R4/R5) → B6 report → B7–B12.
7. **Page clean-up:** F10–F13, one page per change, supervisor pages first.
8. **Later:** Node 22 and Fastify 5 (D1), visible design decisions (U8), white-label and dark mode (U9).

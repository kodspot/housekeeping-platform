# Bug list — 4 Dec 2026

Found by reading the code module by module (7 read-only reviews). Nothing has been fixed yet.
Almost all of these are also on production: dev only adds tests, the rate-limit fix, the night-date fixes and the demo data.

Legend: **Confirmed** = the full code path was traced. **Likely** = the code points to it, but not fully proven. ✔ = re-checked by me in the code.
Impact: security · data loss · wrong data · blocks work · cosmetic.

## Re-check 2026-12-06 (read this first)

The owner asked that nothing be called a bug without checking why the code is that way and the real
scenario. Every entry below was re-sorted. **No entry is fixed until a failing test reproduces a real
scenario** (CLAUDE.md rules 0 and 10).

**1. Proven** (an automated test or a recorded run shows it):
S4, S11, R1, R11, R12, R14, C9, A23, C6.

**2. Traced in the code, not yet proven:** prove with a failing test before fixing; drop it if it cannot be reproduced.
S1, S3, S5, S6, S7, S8, S12, D1, D2, D3, D4, D5, A1, A2, A6, A7, A8, A11, A14, A16, A17, A18, A19, A20,
A21, A22, C1, C2, C3, C5, C7, C8, T1, T3, T4, T5, T6, T7, T8, T10, T11, R3, R4, R5, R6, R8, R9, R10,
G1, G2, G3, G4, U1, I1–I8.
Take care with D2, D3 and D4: they touch the owner's offline queue, which was built on purpose.
Prove them with a real offline run before changing anything.

**3. May be deliberate or a business rule: the owner decides before anything changes.**
- S2: the room QR also opens worker attendance (convenience vs. misuse; a fix means new stickers).
- S9: attendance "off" mode is hidden only in the screens (should the server refuse too?).
- S10: module pages open when a module is switched off.
- A3: no weekly-off box ticked → Sunday off. Deliberate default (attendance overhaul, 2 Aug 2026);
  the owner decides what "none ticked" should mean.
- A4: payable Sundays and holidays before joining or after leaving (pay rule).
- A5: no join date → absent before the worker was added (use the creation date instead?).
- A9: the supervisor's Save overwrites admin and QR marks (who wins?).
- A10: the "no selfie" reason is asked again on every save (compliance vs. effort).
- ~~C6~~: decided 2026-12-23 (floor check-in decision 2): supervisors scan floor posters. Fixed.
- T2: open tickets older than 30 days hidden from supervisors. Side effect of the deliberate 30-day
  list window (25 May 2026).
- T9: the bell chimes on every page load while anything is unread (reminder or noise?).
- R2: today's not-yet-started rounds count in today's % (day target or "missed"?); the red/"overdue"
  marks on them look wrong either way.
- R7: supervisors counted as workers in NABH and analytics (do supervisors clean too?).
- U2: the supervisor attendance page uses older shared files. Set in July while others were newer
  since May, with no reason given; probably accidental.
- Leave module: not reachable; build it or remove it.

**4. Real, but not urgent for the current hospital** (under 100 workers; corrected 2026-12-24: the live hospital DOES have a Night round, 8 PM-6 AM, so N3-N5 matter now):
N1–N5 (night work), A12, A13 (phone set to a non-India time zone), A15 (over 100 workers),
A6, C3, C4, R8 (very large exports or lists).

---

## S. Security (fix first)

- **S1 ✔ A name with a quote mark can run code in someone else's browser, including the super admin's.** A hospital admin names a worker, supervisor, shift or break with `"` plus script. Whoever opens that list runs it, and their login token can be stolen. Cause: the shared `esc()` does not escape quotes, and names are put inside `onclick="…"`.
  - Where: public/js/app.js:58 (`esc`). Used in superadmin-dashboard.html:1097, 1216; admin-attendance.html:617, 830, 836; admin-work-shifts.html:185, 211, 212, 272; supervisor-attendance.html:1104, 1112, 2149, 2157; attendance.html:300; admin-workers.html:426-437; admin-supervisors.html:405-412.
  - security · Confirmed
  - **Fixed 2026-12-06 on dev (Step 4).** Proven first by e2e/tests/name-escaping.spec.js: the admin worker list injected attributes on load. Also found: a backslash in a name escaped the apostrophe guard. Fix: esc() escapes `"`, shared App.escJs (the owner's attendance-page helper) in all 28 handlers, app.js v24 on every page.
- **S2 ✔ Anyone who reads a room's QR sticker can list all workers and mark any of them Present.** The attendance QR uses the same code as the public room QR. No photo is needed, and it overwrites Absent or Leave. Only hospitals on "advanced" attendance mode are affected.
  - Where: public.js:1078-1095, 1266-1350; locations.js:158, 183.
  - security · wrong data · Confirmed
- **S3 ✔ Super admin "Edit user" can silently move the user into another hospital.** The hospital dropdown lists only ACTIVE hospitals in the current filter, so the user's own hospital may be missing and the first one is picked. A supervisor moved this way also breaks their own attendance (409).
  - Where: superadmin-dashboard.html:1108-1123; superadmin.js:285-327.
  - security · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/superadmin-user-move-confirmed).** Server: a different hospital in the edit-user request moves the user only with `confirmTransfer: true` (otherwise 400 CONFIRM_TRANSFER, nothing changed), and a supervisor is never moved (400 SUPERVISOR_NOT_MOVED: their staff record and attendance stay with their hospital). Page: the user's own hospital is always in the list and selected, and choosing another one asks "Move this user to another hospital?" first. Proven first by test/integration/superadmin-user-move.int.test.js (the unasked move went through; so did the supervisor's).
- **S4 ✔ Hospital A can link its workers to hospital B's work shift.** The work shift ID is not checked against the hospital. B's shift IDs are visible on B's public QR page. Afterwards B cannot delete that shift.
  - Where: workers.js:122, 153, 194, 246.
  - Proven by test 2026-12-05: `test/integration/hospital-wall-references.int.test.js` shows B linking its worker to A's work shift through POST /api/workers and PATCH /api/workers/:id, with A's shift details in the answer. Listed there as a known hole until fixed.
  - **Fixed 2026-12-24 on dev (branch fix/worker-work-shift-own-hospital).** POST /workers and PATCH /workers/:id refuse a work shift that is not the hospital's own. The two entries were taken off the wall test's known-holes list first (both then failed), and pass now. Also added: `test/wall-coverage.test.js` (every id path must be in a wall test or have a stated reason; it found two paths never tried, both now tried and refused) and `test/integration/superadmin-only.int.test.js` (every super admin path refuses hospital users).
  - security · Confirmed
- **S5 Supervisors' Aadhaar and blood group are stored unencrypted.** Workers' are encrypted. Old and new Aadhaar values are also written into the audit log.
  - Where: supervisors.js:131-133, 165-169, 228-229, 255-264; attendance.js:3027.
  - security · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/supervisor-identity-encrypted).** A supervisor's Aadhaar number and blood group are encrypted on save in both their login record and their staff record, shown as typed to the admin, and the audit log records only that they changed, not the values. No data is rewritten at release: rows stored as typed are read as they are and encrypted the next time they are saved. Proven first by test/integration/supervisor-identity-encrypted.int.test.js. Encryption (for workers too) only happens when `DATA_ENCRYPTION_KEY` is set on the server; the owner should confirm it is set on production. Old audit rows that already contain Aadhaar numbers are not changed here (owner's follow-up "audit scrub").
- **S6 Photo links keep working with an old login after a password reset, a forced logout or a hospital suspension.**
  - Where: images.js:15-22.
  - security (low) · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/photo-links-follow-login).** The photo path now applies the same checks as every other request: a login from before a password change or forced logout gets 401, a suspended hospital's logins get 403. Proven first by test/integration/photo-links-login.int.test.js (both got through before).
- **S7 Login limits are looser than intended, and login leaks account details.** The adminKey gets 10 tries per 15 min instead of 5, and bootstrap gives 5 more. For an email used in several hospitals, login lists those hospitals before checking the password.
  - Where: auth.js:93-94, 172-176; rateLimits.js:9-13.
  - security (low) · Confirmed
  - **Part fixed 2026-12-24 on dev (branch fix/login-no-account-list).** The list of hospitals for an e-mail is given only after a correct password; a wrong password gets the same "Invalid credentials" as any other wrong login. Proven first by test/integration/login-no-account-list.int.test.js. **Left as it is on purpose:** the super admin key's 10 tries per 15 minutes on the login path. Halving it protects nothing (a long random key cannot be guessed at either rate) and could lock the owner out of the super admin panel for 15 minutes.
- **S8 Photo loading shares one rate-limit allowance per hospital network.** The token travels in `?token=`, not in the header.
  - Where: plugins/security.js:50-58.
  - blocks work · Likely
  - **Fixed 2026-12-06 with S11.** It would have become real once S11 was fixed: photos now count per signed-in user via `?token=`. Proven by test/rate-limit-real-ip.test.js.
- **S9 Attendance "off" mode is only hidden in the page.** The server still accepts attendance writes.
  - security (low) · Confirmed
- **S11 ✔ Per-IP rate limits don't work: each new connection gets a fresh allowance.** Tested on dev: 35 requests on separate connections to a route limited to 30 per minute were all allowed, while the same 35 on one connection were blocked after 30. This weakens the login brute-force limit (10 per 15 min), the adminKey limit and the public-form limits. Cause: Caddy forwards `{remote}` (IP plus port) instead of `{remote_host}`. Fixing it means a whole hospital network will share the login limit, so change the login key to IP + email at the same time.
  - Where: infrastructure/Caddyfile:6-7.
  - security · Confirmed by test on dev (prod uses the same Caddyfile)
  - **Fixed 2026-12-06 on dev (Step 4), together with S8.** Caddy forwards `{remote_host}`. Because a hospital Wi-Fi or a mobile network's shared address then counts as one visitor, every per-address limit now also counts per account, room, worker or link: login per IP + email; complaint and nursing per IP + room; worker QR per IP + room or worker; review and ticket links per IP + link; photos per user. Test: test/rate-limit-real-ip.test.js. Takes effect on a server only after Caddy reloads its config (IMPROVEMENTS O5).
- **S12 ✔ Public complaint forms skip their length limits when a photo is attached.** Without a photo, the description is capped at 500 characters. With a photo, there's no check, so an anonymous visitor can store about 1 MB of text per complaint. The same applies to nursing complaints and POST /tickets.
  - Where: public.js:120-166, 748-785; tickets.js:69-96.
  - security (input validation) · Confirmed
  - **Fixed 2026-12-06 on dev (Step 4).** Proven first by test/integration/form-limits-with-photo.int.test.js. Each form's existing rules now apply with or without a photo (complaint, nursing report, staff ticket); no rule was added or changed. The page's own field limits match, so nothing a real visitor sends is refused.
- **S13 Anyone could fill the database every hospital shares by calling the public attendance address with made-up room codes.** Each refused call wrote an audit row with no hospital, holding whatever code and browser text the caller sent, and the route's limit counted per address AND code, so every made-up code got a fresh allowance. No public route had a limit per address alone. Found 2026-12-24 (master audit).
  - Where: public.js auditPublicAttendance (about line 31) and its callers with no hospital (GET /public/attendance/workers, POST /public/attendance/mark); the per-code key at about line 994.
  - **Fixed 2026-12-25 on dev (branch fix/public-routes-audit-flood).** A refusal where no hospital was identified writes no audit row (an info log line only; nobody's audit log is affected, and no hospital screen ever showed these rows). Rows that do belong to a hospital keep the same fields, with the caller's text cut to 64 characters (browser text 200). All public routes also share one allowance of 300 requests a minute per address, counted before any body is read, on top of each route's own limit (a small counter of our own: @fastify/rate-limit skips a route's own limit once another of its limiters ran). Proven first by test/integration/public-audit-flood.int.test.js (2 rows written) and test/rate-limit-real-ip.test.js (301 made-up codes all answered).
  - security / scale · Fixed
- **S14 A few large uploads sent at once, by anyone, could fill the app's memory and stop every hospital.** Uploads are read whole into memory (up to 5 files of 20 MB per request) before the sign-in check and before the public forms' own limits run; nothing limited how many were in flight. Four 100 MB requests fill the 400 MB container. Found 2026-12-24 (master audit).
  - Where: plugins/content.js (multipart, attachFieldsToBody); @fastify/multipart reads the body in preValidation, before preHandler (sign-in, the public forms' limits).
  - **Fixed 2026-12-25 on dev (branch fix/upload-memory-budget).** Each upload's declared size is checked before its body is read (lib/upload-limits.js `addUploadBudget`): at most 64 MB per request (413 above), at most 64 MB in flight per address and 128 MB for everyone (503 with Retry-After 5 above; the phone outbox retries). A request with no size counts as 64 MB. Phones send about 150 KB per photo; five unshrunk desktop photos are about 60 MB. Proven first by test/upload-budget.test.js. Still open: an image's pixel limit and a size cap in Caddy (next steps).
  - security / every hospital · Fixed
- **S15 Nothing limited how many heavy reports ran at once, so one admin (or a script with one admin login) could stop every hospital.** The attendance report (screen, CSV, PDF, up to 366 days), NABH (400 days), the Analytics report and the PDF reports load hundreds of thousands of rows and build whole files in the one process all hospitals share; the only limit was 1,000 requests a minute per user. Three year-long attendance reports at once already reach about 295 MB of the 400 MB container (incident 19 Oct 2026 notes). Found 2026-12-24 (master audit).
  - Where: analytics.js /analytics/report; attendance.js /attendance/report, /csv, /pdf; nabh.js /nabh/preview, /nabh/report/pdf; reports.js /reports/full; employee360.js /employee360/:id/report.pdf.
  - **Fixed 2026-12-25 on dev (branch fix/heavy-report-gate).** At most one of these runs per hospital and two in all (lib/heavy-gate.js); the rest get 503 with Retry-After 3, which the admin pages retry by themselves (a 503, unlike a 429, does not pause the whole page). One worker's report, the 90-day heatmap and the screens' other calls are not limited. Proven first by test/heavy-gate.test.js. Still open: a database time limit per query (needs a separate address for migrations) and the pool size (owner's production reading).
  - security / every hospital · Fixed
- **S16 Every page address, also a made-up hospital address, ran a database look-up and had no request limit at all.** The page routes were all marked `rateLimit: false`, and each one asked the database whether the hospital exists, so one script requesting random addresses loaded the database every hospital shares. Found 2026-12-24 (master audit).
  - Where: routes/pages.js `pageRateLimit` and `validateOrg`.
  - **Fixed 2026-12-25 on dev (branch fix/page-routes-limits).** Each hospital address's answer (also "no such hospital") is kept for 60 seconds, and the page routes share one allowance of 1,200 requests a minute per address (each page load also brings its CSS, JS, icons and service worker through these routes). A new hospital, or a module switched on, can take up to a minute to show if its address was asked for just before. The manifest and service-worker routes keep their own look-up. Proven first by test/page-routes-limits.test.js (50 requests, 50 look-ups).
  - security / every hospital · Fixed
- **S10 Module pages open even when that module is switched off.** No data is exposed.
  - Where: pages.js:199-206.
  - cosmetic · Confirmed

## D. Data loss

- **D1 ✔ Photos attached to QR complaints and nursing reports are silently dropped.** On production since April 2026 (commit ae7c853). The page never loads `App`, so picking a photo throws an error. The same happens when a guest rejects a fix and attaches a photo.
  - Where: scan.html:343, 546; review.html:236.
  - data loss · Confirmed
  - **Fixed 2026-12-06 on dev (Step 4).** Proven first by e2e/tests/complaint-photo.spec.js ("App is not defined" when a visitor picks a photo). Intent: the public pages deliberately skip app.js to stay light; the 21 Apr 2026 upload-limit change assumed App existed. Fix keeps the pages light: check `typeof App` first, same 20 MB fallback.
- **D2 "Queued, will retry" cleaning submissions get lost.** They are kept only in page memory and retried only when the phone fires "back online". If they sync late, the server rejects them.
  - Where: public/js/app.js:971-995; supervisor-clean.html:694-713.
  - data loss · Confirmed
  - **Re-checked 2026-12-24: covered by the outbox (D6, P2).** Cleaning records are saved on the phone first; this in-memory retry is now only the fallback when the phone cannot store the record.
- **D3 Offline QR self-attendance ("Saved offline") is usually never sent, and the selfie is never kept.**
  - Where: attendance.html:442-511.
  - data loss · Confirmed
  - **Part fixed 2026-12-24 on dev (branch fix/qr-attendance-offline-sent-on-open):** what was saved offline is now also sent when the attendance page next opens, not only if the page was still open when the phone came back online. Test: `e2e/tests/qr-attendance-offline.spec.js`. Left for the owner: the selfie is not kept offline (so an offline mark has no photo), and a mark sent after midnight counts for the day it is sent.
  - **Partly fixed 2026-12-25 on dev (PR #179).** A mark saved on the phone is now put back when the resend gets a 5xx, a 429 or no answer (as the nursing queue does); a 4xx is dropped and logged. Test: test/qr-attendance-offline-queue.test.js. Still the owner's: saving a no-answer press offline (no selfie), an age limit, and the date of a mark sent after midnight.
- **D4 Nursing reports saved offline are lost if the first retry fails.**
  - Where: scan.html:649-664.
  - data loss · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/nursing-offline-retry-kept):** a report leaves the phone only when it was sent; a failed retry puts it back. Test: `e2e/tests/nursing-offline-retry.spec.js`. Still true: photos are not kept offline, only the text.
- **D5 "Reset all data" deletes the hospital's logo file.** Punches, leave and login sessions are left behind.
  - Where: superadmin.js:1250; lib/r2.js:44, 84.
  - wrong data · Confirmed (logo) / Likely (the rest)
- **D6 A cleaning record "queued" on a bad network is lost when the supervisor leaves the page or Android closes Chrome.** The screen says "Submission queued and will sync automatically when online", but the queue is kept only in the open page's memory. Scanning the next room, a reload, or Chrome being closed throws it away; the room then shows as missed although it was cleaned. Proven 2026-12-07 (e2e probe, network cut for the app's API only): queued → next room → network back → 0 records; queued → page reloaded → 0 records. Staying on the page works (retried and saved).
  - Where: js/app.js:982-998 (retryQueue in memory); supervisor-clean.html:718-736.
  - data loss · Proven by a test
  - **Fixed 2026-12-07 on dev (plan P2, outbox).** Submit now saves the record and photos on the phone (IndexedDB, js/outbox.js) and sends them in the background from any supervisor page; the server saves each record once (clientRef) and judges it at press time. Proven by e2e/tests/phone-outbox.spec.js (next room, reload, weak signal, lost answer, shared phone) and on the 2 GB Android emulator (Chrome force-stopped with a record waiting: sent once after reopening).
- **D7 The QR attendance page removes its whole offline list before sending it.** If Chrome is closed while a resend waits for its answer (common on 2 GB phones), those marks are lost. The server ignores a repeated clientRequestId, so removing each mark only after a 2xx answer is safe. The nursing queue has the same design (D4).
  - data loss · Confirmed in the code (found while reviewing M19, 25 Dec)
  - **QR attendance part fixed 2026-12-28 on dev (PR #206).** Each mark stays on the phone until its own answer, and one page never sends it twice at once. Test: test/qr-attendance-queue-keep-until-sent.test.js. The nursing queue (same design) needs a Ticket field so the server can ignore a repeat: owner question.
- **D8 Offline lists treat any 2xx answer as delivered and some saves swallow errors.** A Wi-Fi sign-in page answering 200 would drop a waiting attendance mark or nursing report; attendance.html saveAttOffline and scan.html (fetchTicketStatus, saveOfflineNursingReport, saveTicket) have empty catches, so a full phone store still shows "Saved offline" (rule 9).
  - data loss in rare cases · Confirmed in the code (found while fixing M19/M57, 25 Dec)
  - **Fixed 2026-12-28 on dev (PR #207).** Only the app's own JSON answer counts as delivered; failed saves to the phone are logged and the visitor is told the truth. Test: test/visitor-queues-honest.test.js.

## A. Attendance and payroll

- **A1 Punching out a forgotten worker the next morning records about 25 hours worked and 17 hours overtime.** A single punch also has no date limit for supervisors.
  - Where: time-punch.js:182-213 (also :777; attendance.js:1745).
  - wrong data · Confirmed
- **A2 Clock-in hours ignore the hospital's default work shift.** It hits every supervisor's own punches: their linked worker never has a work shift, so the result is wrong late/overtime figures or no hours at all.
  - Where: time-punch.js:195-199, 64-78, 513-515, 691-694, 806.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/punch-hours-default-work-shift):** the hours calculation falls back to the hospital's default work shift, as the roster and the attendance QR already did; with no default set nothing changes. Test: `test/integration/punch-default-work-shift.int.test.js`. Stored hours of past days are not recalculated.
- **A3 ✔ "No fixed weekly off" is treated as "Sunday off".** Each worker gets 4-5 extra payable days a month. You can see it on dev: Demo City Hospital is open every day.
  - Where: services/attendance-calendar.js:112.
  - wrong data · Confirmed
- **A4 Payable days include Sundays and holidays from before a worker joined or after they left.** Please confirm this is not an intended pay rule.
  - Where: attendance.js:2021, 2205, 2415, 2846.
  - wrong data · Confirmed in code
- **A5 A worker with no join date shows Absent for every day before they were added.** You can see it on dev: the monthly report shows the demo staff absent before the two weeks of history.
  - Where: services/attendance-calendar.js:159-162.
  - wrong data · Confirmed
- **A6 The attendance CSV stops at 10,000 rows, so later days show everyone Absent.** The screen and PDF have no cap and disagree with it.
  - Where: attendance.js:2138-2143.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #166).** No cap: the CSV reads every row of the period with only workerId, date and status (300 workers x 366 days: about 1.4 s, 75 MB). Test: test/integration/attendance-csv-complete.int.test.js.
- **A7 ✔ Break buttons fail with "Validation failed" unless breaks are named exactly "Tea Break" or "Lunch Break".** You can see it on dev: Demo City's breaks are "Tea break" and "Lunch".
  - Where: time-punch.js:669; supervisor-attendance.html:2331-2348.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #223).** Any break the hospital set up works; names of another hospital are still refused. Test: test/integration/break-names-any.int.test.js. The admin edit box still knows only the two old names (A28).
- **A8 A break on a worker who never clocked in turns them HALF_DAY, and the break end shows as their clock-in.** This is the root cause of the known "HALF_DAY refused next break".
  - Where: time-punch.js:754-770; attendance-calc.js:207, 217-219.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/break-without-clock-in):** a break taken before any clock-in is no longer read as a clock-in; the worker's status and times stay as marked. Test: `test/integration/break-without-clock-in.int.test.js`. Rows already turned HALF_DAY this way are not corrected.
- **A9 Supervisor "Save" re-saves every worker.** It overwrites QR self-marks and admin marks (source, marked-by, notes), so a supervisor can override an admin this way.
  - Where: supervisor-attendance.html:1374-1391; attendance.js:1075-1082.
  - wrong data · Confirmed
  - **Fixed 2026-12-30 on dev (PR #268), owner decision.** Save sends only new or changed marks; the server leaves a mark alone when it is sent again exactly as saved. Who may correct a mark is unchanged (owner question, section W). Tests: supervisor-save-only-changed.test.js, attendance-save-only-changed.int.test.js.
- **A10 In semi and advanced modes, every save asks again for a "no selfie" reason for each worker already saved.**
  - Where: supervisor-attendance.html:1408-1431, 1807.
  - blocks work · Confirmed
  - **Built, held for the owner (branch fix/no-selfie-reason-once, 25 Dec).** An unchanged saved Present row with a no-selfie reason on file would not be asked again. Merge or drop on your answer (compliance vs effort).
  - **Fixed 2026-12-30 on dev (PR #268), owner decision:** a saved reason stays with its mark and is asked once. The held branch is no longer needed.
- **A11 Half-day (1st/2nd) and leave-type buttons show no selection when tapped.**
  - Where: supervisor-attendance.html:1061-1069, 1162-1196.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #175).** The half-day and leave-type buttons are built like the status buttons, so a tap and Clear show the choice. Test: test/supervisor-attendance-page.test.js.
- **A12 A phone set to the wrong timezone defaults attendance to yesterday's date.**
  - Where: supervisor-attendance.html:534-537; admin-attendance.html:454-457.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev: supervisor page (PR #176) and admin page (PR #171).** Both start on today's India date whatever the device's time zone. Tests: test/supervisor-attendance-page.test.js, e2e/tests/admin-attendance-india-time.spec.js.
- **A13 The admin attendance edit box shifts punch times on a device not set to India time.**
  - Where: admin-attendance.html:1306-1311.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #171).** The edit box shows and saves India times on a computer set to another time zone. Test: e2e/tests/admin-attendance-india-time.spec.js. The daily table's First In / Last Out columns still use the computer's time zone (A26).
- **A14 Work Shifts → Assign Workers: unticking a worker does nothing, and unticking everyone gives an error.**
  - Where: admin-work-shifts.html:433-459.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #173).** The dialog keeps the ticked set while open, and Save sends only the difference (assign the newly ticked, unassign the unticked). Tests: test/admin-work-shifts-page.test.js, test/integration/work-shifts-page.int.test.js. Follow-ups in A27.
- **A15 Worker lists stop at 100 workers.** This affects Assign Workers and the cleaning-screen worker picker.
  - Where: workers.js:49; admin-work-shifts.html:381; supervisor-clean.html:404.
  - blocks work (only for hospitals with more than 100 workers) · Confirmed
  - **Fixed 2026-12-25 on dev (PR #140).** GET /workers gives up to 1000 per page (the default 25 and paging unchanged). Test: test/integration/worker-list-limit.int.test.js. The ticket-resolve picker still asks for 100 (supervisor-tickets.html): its own follow-up.
  - **Ticket resolve picker fixed 2026-12-25 on dev (PR #162):** it asks for 500 workers like the other pickers. Test: test/ticket-worker-picker.test.js.
- **A16 A grace time of 0 minutes is saved as 10.**
  - Where: admin-work-shifts.html:310.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #172).** A typed 0 is saved as 0; only an empty box keeps the default 10. Tests: test/admin-work-shifts-page.test.js, test/integration/work-shifts-page.int.test.js. Follow-ups in A27.
- **A17 The "India Preset" puts Holi, Dussehra and Diwali on the same dates every year.** The success message also says "undefined holidays added".
  - Where: admin-attendance.html:1744-1759.
  - wrong data · Confirmed
- **A18 The admin floor dropdown repeats supervisor names and adds up workers from all of history.**
  - Where: admin-attendance.html:603-605; attendance.js:3121-3148.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #168).** The floor list counts the chosen day only, each supervisor and each worker once. Tests: test/integration/admin-floor-list.int.test.js, e2e/tests/admin-floor-list.spec.js.
- **A19 The supervisor floor picker lists deactivated floors, and picking one gives "Location not found".**
  - Where: supervisor-attendance.html:734.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #174).** The supervisor floor picker skips deactivated buildings and floors. Test: test/supervisor-attendance-page.test.js. The list it reads (GET /locations?tree=true) still carries deactivated children (C12).
- **A20 In admin edit, clearing both times says "updated", but the punches stay.**
  - Where: admin-attendance.html:1489-1494.
  - wrong data · Confirmed
  - **Fixed (honest message) 2026-12-25 on dev (PR #169).** Emptying both times now says plainly that the times were not removed; whether that should remove the day's punches is an owner question. Test: e2e/tests/admin-edit-clear-times.spec.js.
- **A21 The QR off-hours warning shows the raw code "OUT_OF_WORK_SHIFT_WINDOW".**
  - Where: admin-attendance.html:829.
  - cosmetic · Confirmed
  - **Fixed 2026-12-25 on dev (PR #170).** The warning shows words, not the raw code. Tests: e2e/tests/qr-flag-readable.spec.js, test/attendance-flag-labels.test.js.
- **A22 Creating a supervisor whose employee ID a worker already uses shows an error, but the login is still created.** That supervisor's own attendance screen then fails every time.
  - Where: supervisors.js:118-172, 220-264.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #142).** Create saves the login and its linked worker in one write (both or neither); edit saves the login, its audit row and the linked worker in one transaction. Test: test/integration/supervisor-create-all-or-nothing.int.test.js.
- **A23 ✔ A supervisor working two floors in a day: the cleaning screen's "✓ Present" workers were wrong on both floors.** Found 2026-12-07 (owner report), proven by a recorded run.
  - Why: the Attendance screen kept one roster per supervisor per day and moved it to the new floor ("Change floor" or the floor's QR), so floor 1 lost its workers and floor 2 got floor 1's workers too. Also, a worker who marked themself at one floor's QR did not show on another floor where a supervisor added them.
  - Where: supervisor-attendance.html createRoster/resolveQrAndStart (PATCH /duty-roster/:id), attendance.js GET /attendance/present-workers.
  - Fixed on dev (branch fix/floor-rosters): one roster per floor, opened or started, never moved; present on a floor = marked there or added to that floor's roster by any supervisor (owner rule 2026-12-07). Tests: e2e floor-rosters.spec.js, test/integration/present-workers.int.test.js, hospital wall.
  - blocks work · Fixed
- **A24 ✔ The audit log shows a supervisor's work-shift change under a raw name.** The screen's label list has `attendance_worker_shift_updated_by_supervisor`, but the server writes `worker_work_shift_updated_by_supervisor`. Found 2026-12-07 (floor check-in research).
  - Where: admin-audit-logs.html:228; attendance.js:3420.
  - cosmetic · Fixed on dev (PR #65; test/audit-labels.test.js failed before)
- **A25 ✔ Floor roster actions (`duty_roster_*`) have no readable label in the audit log.** Found 2026-12-07.
  - Where: admin-audit-logs.html label list; duty-roster routes.
  - cosmetic · Fixed on dev (PR #65; test/audit-labels.test.js failed before)
- **A26b The holiday list in admin attendance shows each date one day early on a computer west of UTC** (admin-attendance.html ~1753, toLocaleDateString without a time zone).
  - display only · Confirmed by the A26 review (28 Dec)
- **A26 The admin attendance daily table shows First In, Last Out and Time in the computer's time zone** (toLocaleTimeString). On a computer not set to India time they disagree with the edit box (A13 family).
  - display only · Confirmed (found while fixing A12/A13, 25 Dec)
  - **Fixed 2026-12-28 on dev (PR #235).** The three cells use India time. Test: admin-daily-table-india-time.test.js.
- **A27 Work shift follow-ups.** "Workers assigned!" also shows when workers were only removed or nothing changed; the shift card shows no "Grace" label when grace is 0; the supervisor early-punch prompt reads a 0 grace as 10 (supervisor-attendance.html) and 15 (shift config), so no reason is asked within 10 minutes of the start or end (owner question: should 0 grace mean more prompts?); POST /work-shifts/unassign takes no shift id, so a stale Assign dialog can undo another admin's move (rare).
  - cosmetic, one owner question · Confirmed (found while fixing A14/A16, 25 Dec)
- **A28 The admin attendance edit box knows only the break names "Tea Break" and "Lunch Break".** A custom-named break (e.g. "Lunch", which works on the supervisor page since A7) is read there as a clock-in or clock-out, so its time can land in the check-out box.
  - wrong data in admin edits · Confirmed by the A7 review (admin-attendance.html around 1397-1406)
  - **Fixed 2026-12-25 on dev (PR #229).** The edit box treats every break the hospital set up (plus the two old names) as a break; two breaks fill the Tea and Lunch boxes in time order, so a save keeps the day in order. Test: test/admin-edit-break-names.test.js.
- **A28a A "Tea Break" later in the day than a "Lunch Break" is saved with lunch and check-out on the next day** by the admin edit box (the server files tea before lunch and moves a time that is not after the previous punch to the next day).
  - wrong data in admin edits · Confirmed by the A28 review (attendance.js admin-edit-full)
  - **Fixed 2026-12-28 on dev (PR #235).** Both breaks are placed from the check-in and saved in time order (also night shifts). Test: admin-edit-break-order.int.test.js.
- **A28b Saving changed times in the admin edit box deletes any punch the box cannot show** (a third break, a second clock-in pair): the day's punches are replaced by what the box shows, with no warning. The audit row keeps the old punches (oldValue), so they can be restored by hand.
  - data loss in rare cases · Confirmed in the code (attendance.js admin-edit-full: deleteMany, then createMany) · Owner question: refuse such a save, ask for confirmation, or keep the extra punches?
- **A28c A save in the admin edit box renames break notes to "Tea Break" / "Lunch Break"**, so the supervisor page no longer matches a custom break such as "Lunch".
  - wrong labels · Confirmed by the A28 review · Owner question: keep the hospital's own break names on save?
  - Related, open: **A28d** two breaks that start at the same time or overlap still push lunch and check-out to the next day and answer 200 (should be refused). Confirmed by the A28a review.
- **A28d The edit box reads break names only from active work shifts**, so a break named only in a shift switched off later is still read as a clock-in or clock-out.
  - rare · Confirmed by the A28 review (GET /attendance/work-shifts returns active shifts only)

## N. Night work (your current hospital works days only; matters for hospitals with night rounds or shifts)

- **N1 Night-shift breaks after midnight are never deducted, so night workers get 30 minutes of false overtime every night.**
  - Where: attendance-calc.js:109-115.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #177).** Breaks after midnight are deducted for night shifts. Test: test/attendance-calc-night-breaks.test.js. Rows filed under the calendar date after midnight follow a different date model (N6).
- **N2 Admin edit puts an after-midnight check-in on the wrong day.**
  - Where: attendance.js:1396.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #178).** An after-midnight check-in typed by the admin goes on the morning after; times already stored keep their day. Test: test/integration/admin-edit-night-check-in.int.test.js. Which date a night belongs to is still the owner's decision (N6).
- **N3 A room cleaned after midnight is blocked from the next night's round ("already cleaned today").** Two cleanings in the same night are both saved.
  - Where: cleaning.js:219-228, 299-304.
  - blocks work · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/night-round-clean-again-next-night):** "once per round" now means once per night for a round over midnight (`roundOccurrence` in `services/round-times.js`): 1 AM belongs to the night that began the evening before. Tests: `test/round-occurrence.test.js`, `test/integration/night-round-next-night.int.test.js`. Reports still file an after-midnight cleaning under the next calendar day (N5, open). The live hospital has the Night round switched on (owner's screens, 2026-12-24).
- **N4 A night round cannot be submitted after 06:00, even late with a reason, and the error says "not started yet".**
  - Where: cleaning.js:144-149; supervisor-clean.html:268-272.
  - **Fixed 2026-12-25 on dev (branch fix/night-round-late-after-six).** Server: a round over midnight has always started (after it ends, the moment belongs to the night that began the evening before, `roundOccurrence`, N3), so at 07:00 a Night record is a late one for last night: a reason is asked (SHIFT_MISMATCH), and a room already cleaned that night is a duplicate. Day rounds that have not started are still refused. Page: the ended night round is offered as an extra choice at the end of the list; the default choice is as before (General between 06:00 and the first day round). Proven first by test/integration/night-round-late.int.test.js and test/clean-page-night-option.test.js. Reports still file an after-midnight cleaning under the next calendar day (N5, open).
  - blocks work · Confirmed
- **N5 A night round done before midnight shows as overdue for most of the next day.** It also pushes the room up "Problem Locations".
  - Where: analytics.js:681, 876, 958.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #212).** Today's overdue list, Problem Locations, room board and the AI assistant (overdue, problem score, daily summary, room status) count a night round across midnight as one night (shared todaysRounds). Test: test/integration/night-round-not-overdue-next-day.int.test.js. Still by calendar day: past-date views and the PDF overdueToday.
- **N6 After-midnight attendance marks are filed under the calendar date, while the calculation reads a row as the night that starts on its date.** The worker QR and the supervisor page (opened after midnight) file a night worker's mark under the new date; time punches let a supervisor pick yesterday; the calculation, the admin edit and the night breaks treat a row as the night starting on its date. A calendar-filed night row shows "early 1440 min".
  - wrong data, pay · Confirmed · **Owner decision first:** which date a night shift belongs to.

## C. Cleaning, rooms, QR

- **C1 If the page stays open across a round change, submit asks for a reason but the reason box stays hidden.** Photos are uploaded first and wasted, and the cleanup job never deletes them.
  - Where: cleaning.js:254-294; supervisor-clean.html:283-285, 379.
  - blocks work · Confirmed
  - **Fixed on branch, PR #224 held for the 2 GB Android check (25 Dec).** Submit checks the round again and the server checks the reason before storing photos. Tests: test/clean-page-round-change.test.js, test/integration/late-reason-before-photos.int.test.js.
  - **Merged 2026-12-28 (PR #224)** after the 2 GB Android check.
- **C2 ✔ New round timings take up to 5 minutes to apply to cleaning submissions.** The cache-clear never runs.
  - Where: cleaning.js:79; attendance.js:3290.
  - blocks work · Confirmed
  - **Fixed 2026-12-07 on dev.** Proven first by test/integration/round-times-cache.int.test.js (admin moves Afternoon to have started 2 h ago; the next submission was still refused "not started yet"). Cause: the clear was a Fastify decorator visible only inside the cleaning routes. Fix: the 5-minute copy now lives in services/round-times.js (`orgRoundTimes`), and saving round times calls `forgetRoundTimes` directly.
- **C3 The cleaning CSV export silently stops at 5,000 rows.**
  - Where: cleaning.js:470.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (branch fix/cleaning-csv-complete).** The export (no date limit: all history without dates) kept only the newest 5,000 rows. It now reads the records in batches of 2,000 and streams the file, so it is complete and memory stays bounded; the bytes are as before. It counts as a heavy report (one per hospital at a time, S15). Proven first by test/integration/cleaning-csv-complete.int.test.js (5,200 records: 5,000 before).
- **C4 QR card printing fails for more than 500 rooms.**
  - Where: locations.js:203; admin-qr-print.html:498-504.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #216).** QR cards print for hospitals with more than 500 rooms, in batches. Tests: test/integration/qr-svgs-chunk.int.test.js, test/qr-print-large-hospital.test.js.
- **C5 Printed QR cards show a web address that goes nowhere (`https://<slug>.kodspot.com/<code>`).**
  - Where: public/js/qr-card.js:516-520.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #217).** Printed cards show the address the QR encodes (bulk print page and Locations page). Test: test/locations-qr-card-address.test.js. Owner check: the card wording.
- **C6 ✔ The supervisor's in-app scanner rejects attendance QR posters (`/a/` links).**
  - Where: supervisor-scan.html:250.
  - Fixed on dev (branch feat/floor-posters, floor check-in step 1): the Scan screen reads `/a/` links; floor posters print in every attendance mode except off ("Supervisor floor check-in" outside advanced); the poster opened by the phone camera in basic/semi leads the supervisor on instead of "Attendance Not Available". Test: e2e floor-posters.spec.js.
  - blocks work · Fixed
- **C7 Two supervisors submitting the same room and round at the same moment can both be saved.**
  - Where: cleaning.js:296-315.
  - wrong data · Likely (rare)
  - **Proven and fixed 2026-12-25 on dev (branch fix/cleaning-same-moment-c7).** The in-transaction re-check was a read then a write with no lock; two supervisors' submits both read nothing and both wrote (test/integration/cleaning-same-moment.int.test.js: two records on the first try). The transaction now first takes a Postgres advisory lock on hospital + room + round (only when duplicates are not allowed), so the second waits and gets "already cleaned". The loser's photos are still uploaded before the check (left in the bucket, as for any refused submit). The same gap for two open vacancies of one room is not fixed here.
- **C8 HEIC photos (some Samsung phones) are probably rejected.**
  - Where: cleaning.js:36-46.
  - blocks work · Likely
  - **Fixed 2026-12-28 on dev (PR #235).** A HEIC photo the server cannot read gets a clear message, and the reason is logged. Test: heic-photo-clear-error.int.test.js. Open: the phone still accepts and uploads HEIC first (see C8b).
  - Open: **C8b** the phone accepts a HEIC photo and uploads it before the server refuses it (data wasted on 3G; a record saved offline is refused later). Refuse it when chosen? Owner question.

- **C9 ✔ A room without a cleaning schedule makes every phone log an error.** The cleaning page asks for the room's schedule; the server answers 404 "No schedule found", which the page reads as "no schedule", so it works, but each phone logs a failed request. Found 2026-12-05 by the phone-journey console check, which allows it for now.
  - Where: locations.js:526; supervisor-clean.html:311.
  - Fix: answer 200 with no schedule (keep the page working with both during the change). cosmetic · Confirmed
  - **Fixed 2026-12-28 on dev (PR #239).** The page asks with ?optional=1 and gets null for a room without a schedule (old pages still get the 404). Test: room-schedule-optional.int.test.js.
- **C10 ✔ A supervisor page link without the hospital's address gives "page not found".** When a phone has a supervisor login but no saved hospital address, the floor poster's "Supervisor Panel" link (advanced mode) goes to `/supervisor-attendance?qr=…` and a room QR sends the supervisor to `/supervisor-clean?qr=…`. Such one-part addresses are caught by the hospital-address route and answer 404 "Organization not found". Proven 2026-12-23 on app.dev.kodspot.in: `/supervisor-scan` → 404, `/demo-city-hospital/hk/supervisor-scan` → 200. (Floor check-in step 1, PR #59, first called this "not a bug" from reading errors.js; the real server proved otherwise.) Rare: the address is saved at sign-in.
  - Where: attendance.html:171, scan.html:167 (fallbacks); routes/pages.js hospital-address route.
  - Fixed on dev (branch fix/supervisor-links-hospital-address): both links use the location's own hospital address when none is saved. Test: e2e supervisor-links.spec.js (failed before with the one-part addresses). blocks work (rare) · Fixed

- **C11 Whether a round has started, and whether a cleaning is late, is read from the server's own clock, not India time.** Found 2026-12-24. `cleaning.js` uses `now.getHours()` in three places (expected round, inside the round's window, round started). Correct only because production and dev run with `TZ=Asia/Kolkata` (docker-compose.yml); a server started without it would refuse or mark late at the wrong hours. Two existing tests (`cleaning-outbox`, `round-times-cache`) are written around the server clock, so changing it means changing them: owner's OK needed.
  - Where: cleaning.js:78, 102, 111.
  - blocks work · Confirmed (CI's UTC pass: the night-round test got 400 "not started yet" at 9 PM India time)
  - **Fixed for cleaning 2026-12-24 on dev (branch fix/round-checks-india-time-c11):** the three round checks use India time whatever the server clock; the night-round test now runs in CI's UTC pass too. Two tests that read the server's hour now read the India hour (owner left the approach to engineering, 2026-12-24). Still open, same cause: the attendance QR's work-shift window in `public.js:972, 1333` (no test yet).
  - **Attendance QR part fixed 2026-12-25 on dev (branch fix/qr-attendance-india-time-c11).** The worker's own QR mark and the QR worker list took their day (`getFullYear/getMonth/getDate`) and the "outside the work shift" check (`getHours`) from the server clock's zone: a 01:30 India-time mark on a server without TZ was filed under the day before and flagged as outside a 00:00-06:00 shift. They now use the shared India date (`getISTDateStr`) and India minutes. Proven first by test/integration/qr-attendance-india-time.int.test.js, which forces a UTC server clock (failed: filed under 16 Sep; the list missed the 17 Sep mark). With this, no server-clock day or hour is left in the cleaning and attendance-QR paths (the container's TZ setting stays as a second guard).
- **C12 GET /locations?tree=true returns deactivated floors and rooms as children; `active=true` filters only buildings.** Used by the supervisor floor picker (filtered in the page since A19) and admin-workers.html. The picker's "N rooms" count includes deactivated rooms. /locations/tree?active=true already filters correctly.
  - wrong data (lists) · Confirmed on the test database (found while fixing A19, 25 Dec)
  - **Fixed 2026-12-25 on dev (PR #193).** With active=true the tree also leaves out switched-off floors and rooms; without it the answer is unchanged. Test: test/integration/locations-tree-active.int.test.js.
- **C13 The admin's flag reason on a cleaning record has no length limit on the server** (PATCH /cleaning-records/:id/flag), unlike notes and late reasons since PR #197.
  - **Fixed 2026-12-25 on dev (PR #220).** 500 characters, as the page allows. Test: test/integration/flag-reason-limit.int.test.js.

## T. Tickets and notifications

- **T1 If an admin reopens a resolved QR complaint, it closes itself within 30 minutes as "Guest Confirmed".** The patient's old link can also still close it.
  - Where: tickets.js:30-44, 297.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/reopened-complaint-stays-open):** when the admin sets a resolved complaint back to Open or In Progress, its review window and review link end. Test: `test/integration/reopened-complaint-stays-open.int.test.js`.
- **T2 Open tickets older than 30 days disappear from the supervisor page, though the Pool count still includes them.** The admin's "All Status" view hides them too.
  - Where: tickets.js:174-182, 217; supervisor-tickets.html:236.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #214).** Open and in-progress tickets stay on the supervisor and admin lists at any age; the 30-day window applies to closed ones as before. Test: test/integration/old-open-tickets-visible.int.test.js.
- **T3 When an admin un-assigns an In Progress ticket, no supervisor can see it any more.**
  - Where: tickets.js:297, 144-147.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #156).** When the admin un-assigns an In Progress ticket, it goes back to Open in the pool, where any supervisor sees it and can pick it up. Test: test/integration/unassigned-ticket-back-to-pool.int.test.js. Tickets already stuck (In Progress, nobody assigned) stay so until the admin sets them to Open once (owner question).
- **T4 Tickets of a deactivated supervisor get stuck, and admin edits fail with "Assignee not found".**
  - Where: tickets.js:288-293.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #157).** The admin can edit a deactivated supervisor's ticket and hand it to another supervisor; only a new assignee is checked. Test: test/integration/inactive-assignee-ticket-edit.int.test.js. Whether deactivating a supervisor should send their open tickets back to the pool is an owner question.
- **T5 Urgent tickets sort like Normal, below High, on the supervisor page.**
  - Where: supervisor-tickets.html:305-306.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #159).** Urgent tickets come first on the supervisor's list. Test: test/supervisor-tickets-urgent-first.test.js.
- **T6 Tickets a patient rejected (open again) still count as resolved in NABH and analytics.**
  - Where: public.js:610-624; nabh.js:171, 177; analytics.js:1299.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/rejected-ticket-not-resolved):** NABH and Analytics count a complaint as resolved only while its status is Resolved or Closed. Test: `test/integration/rejected-ticket-not-resolved.int.test.js`. Past NABH periods with rejected complaints will show a lower resolution rate than a PDF printed earlier.
- **T7 A ticket fixed again after a rejection lists both crews as having resolved it.**
  - Where: tickets.js:509-511.
  - wrong data (low) · Confirmed
  - **Fixed 2026-12-25 on dev (PR #158).** A ticket fixed again lists only the crew of the new fix; a second fix with no workers ticked lists none; a hand-made workerIds that is not a list is ignored. Test: test/integration/ticket-resolved-by-crew.int.test.js. Tickets already stored with two crews stay as they are.
- **T8 Bell notifications for nursing reports and rejections don't open the ticket, and nursing alerts stay unread.** A rejection also notifies the assigned supervisor twice.
  - Where: app.js:1324; tickets.js:555-564; public.js:656-673.
  - cosmetic · Confirmed
  - **Fixed 2026-12-28 on dev (PR #236).** Both alerts open their ticket and supervisors' alerts clear when the ticket is resolved. Test: bell-notifications.test.js.
- **T9 The bell chimes and shows a "new" toast on every page load whenever anything is unread.**
  - Where: app.js:1109, 1206.
  - cosmetic · Confirmed
  - **Fixed 2026-12-28 on dev (PR #236).** The bell chimes once per new notification per user and browser, and still chimes when it cannot tell. Test: bell-notifications.test.js.
- **T10 The "New Ticket" pop-up doesn't fire for the first ticket when the list was empty.**
  - Where: admin-tickets.html:735; supervisor-tickets.html:661.
  - cosmetic · Confirmed
  - **Fixed 2026-12-25 on dev (PR #160).** On the admin and supervisor ticket pages the first new ticket after an empty list pops up with its chime. Test: test/first-ticket-popup.test.js. Still open (cosmetic): after an empty list, an old ticket that becomes visible again (guest rejection, reopen, back to the pool) also pops up as new.
- **T11 The review page says "You've already submitted ✅" when the system auto-accepted the fix.**
  - Where: review.html:129-131.
  - cosmetic · Confirmed
  - **Fixed 2026-12-25 on dev (PR #161).** The review page no longer says "You've already submitted" for an accepted fix; it says the resolution has been accepted and how to raise the issue again. Test: test/review-auto-accepted-message.test.js. Saying "accepted automatically" needs one added field in the public review answer (owner question).

## R. Dashboard, analytics, reports, NABH

- **R1 Dashboard "today" numbers include yesterday.** The attendance tiles show yesterday (found earlier). Floor and supervisor coverage add yesterday's rosters, and Analytics floor presence adds the day before the chosen start date.
  - Where: analytics.js:56, 102, 110, 316, 327, 332, 559-560, 1126.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #132).** Attendance, roster and punch dates are @db.Date (UTC midnight of the India date); analytics compared them with India midnight, read as the day before. The dashboard (Attendance Today, Clocked In, floor and supervisor coverage) and Analytics floor presence now use the India date. Saved answers changed on purpose (dashboard tiles). Test: test/integration/dashboard-today.int.test.js.
- **R2 Rounds that haven't started yet today count as missed.** This causes the red heatmap cells, a low completion %, a low NABH score on the 1st of the month, and "overdue" afternoon rounds in the PDF.
  - Where: analytics.js:360, 1197, 1256, 1473-1478, 1575; reports.js:700-704, 831; nabh.js:109.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/rounds-not-started-not-counted). Owner's rule: today's figures count only rounds that have started; a round is missed only after it has ended; a round still running is not done yet, not missed.** One shared check (`roundState` in services/round-times.js: upcoming / running / ended) is used by the dashboard (new `upcoming` count per round), the analytics report, heatmap and room history (today's cell is red only when a round ended undone, otherwise "Upcoming"), NABH for a period that includes today, the PDF's round progress (its line now reads "Not done yet today") and the AI assistant. Past days are unchanged. Proven first by test/integration/rounds-not-started.int.test.js. Saved answers changed on purpose (clock 12:00, two Evening rounds not started): dashboard 63% → 83%, pdf-report-data, ai-dashboard, ai-room-status.
- **R3 ✔ On Sundays, clicking "This Week" freezes the Analytics page.**
  - Where: admin-analytics.html:371; analytics.js:1044.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PR #133).** On Sundays the page's getWeekStart() gave the next Monday (getDay() is 0), so "This Week" asked for from > to and the server refused it. It now counts back to Monday. Test: test/analytics-week-on-sunday.test.js (runs the page's helpers in node).
- **R4 Rooms set to "Weekly" are expected every day on the overdue list, heatmap, room board, Problem Locations and PDF.**
  - Where: analytics.js:350-358, 745-747, 872-876, 978, 1452-1469, 1550; reports.js:687-691.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/weekly-rooms-due-once-a-week).** Rule (the schedule has no weekday): a weekly room is due on a day only when its round was not cleaned in the six days before; cleaned within the week = not due. One shared check (services/weekly-rounds.js) is used by the dashboard, overdue list, problem locations, room board, heatmap, room history, the PDF's round progress and the AI assistant; the room board, heatmap and history show such days as "Not due" (status `NOT_DUE`), not as missed. Period totals (analytics report, NABH) already counted one round per seven days and are unchanged. Proven first by test/integration/weekly-rooms.int.test.js (all five checks failed). Saved answers unchanged (the saved hospital has no weekly room).
- **R5 Analytics "Completion Rate" is inflated by unscheduled rooms and extra records.** It can go above 100% and disagrees with NABH.
  - Where: analytics.js:1259-1278.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/analytics-completion-counts-rounds).** The report's per-room and overall completion count required rounds that were done (new field `done`), not every record; `cleaned` still gives the number of records. Proven first by test/integration/analytics-completion-rounds.int.test.js (1 of 2 rounds done showed 100% for the room; overall counted 6 records over 2 rounds). It now gives 50%, the same as NABH. The analytics page shows "Rounds done" with the record count beside it when they differ. Saved answer `analytics-report` gains `done`; no rate in it changed.
- **R6 The Evening round is missing from "Round Completion Rates", and Evening progress bars are invisible.**
  - Where: analytics.js:1368-1373; CSS in admin-dashboard.html and admin-analytics.html.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/evening-round-shown).** The analytics report answers EVENING in "Round Completion Rates", and Evening bars have a colour on the dashboard (round progress) and analytics (rounds chart) pages. Test: test/evening-round-shown.test.js (failed first on all three). Saved answer `analytics-report` gains the EVENING entry on purpose.
- **R7 Supervisors are counted as workers in NABH "Active Workers", Analytics and dashboard performance.**
  - Where: nabh.js:74; analytics.js:1115-1118; worker-performance.js:37.
  - wrong data · Confirmed
  - **Left for the owner (25 Dec).** Commit 82de8a7 kept supervisors in reports on purpose. Question: count cleaning staff only (type WORKER) in NABH Active Workers, the report total and the ranking? NABH also shows supervisors separately, so today each is counted twice.
- **R8 Employee 360 "Cleanings" stops at 500, in the page and the PDF.**
  - Where: employee-days.js:155, 342; employee360.js:88, 211.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #167).** Cleanings and its summary count the whole period; the day-by-day detail still shows the most recent 500, as decided in 102510a. Test: test/integration/employee360-cleanings-complete.int.test.js. The Employee 360 page does not say the detail stops at 500 (R19).
- **R9 The org PDF's "Problem Locations" section is probably always empty.**
  - Where: reports.js:713.
  - wrong data · Likely
  - **Fixed 2026-12-25 on dev (PR #163).** The ticket count asked Prisma for locationId "not null" on a required field; Prisma refused it and the error was swallowed. The filter is removed and the error is logged. Test: test/integration/pdf-problem-locations.int.test.js; golden pdf-report-data.json changed on purpose. The same filter is still in the AI supervisor summary (I10).
- **R10 The "Cleaning Activity (7 Days)" chart shows 30 days, and the heatmap's "This Year" fails.**
  - Where: admin-dashboard.html:395, 901; analytics.js:1410.
  - cosmetic · Confirmed
  - **Fixed 2026-12-25 on dev (branch fix/dashboard-chart-days).** The chart's 30 days are deliberate (e22b5f8, May 2026, "surface full 30-day window"); its title and empty message now say 30 days. The heatmap allows at most 90 days, so a longer period ("This Year") now shows its last 90 days with a note instead of "Could not load heatmap". Test: test/heatmap-period.test.js (runs the page's helper in node).
- **R11 ✔ Report numbers depend on the database server's time zone.** 6 report tests (report-activity, analytics-report) give different counts when the database runs in India time (for example 30 instead of 31 cleanings in a month). Production's database uses the official postgres image default, UTC, the same as CI, so production is correct today. Found 2026-12-05 while running the tests on a local database that inherited India time from Windows.
  - Where: test/integration/report-activity.int.test.js, analytics-report.int.test.js; the queries in src/services/report-activity.js and the analytics report.
  - Risk: the server move (GCP→AWS) must keep the database in UTC, or reports shift.
  - Done: e2e/local-db.js now starts in UTC, so local runs match production (Step 2).
  - wrong data (only if the database time zone changes) · Confirmed

- **R12 ✔ Lists sorted by one number keep a random order for equal entries.** The analytics report's room list (sorted by completion rate only) and the NABH per-type table (sorted by required count only) come back in database order when two entries are equal, so they can swap places between page loads or between two prints of the same report. Found 2026-12-05 by the golden screen test, which orders such ties by name for now.
  - Where: analytics.js:1272 (`locationBreakdown`), nabh.js:226 (`types`); also ai.js `fetchRoomStatusData` (no ORDER BY at all; seen on CI 2026-12-06).
  - Fix: add a second sort key (name). cosmetic · Confirmed

  - **Fixed 2026-12-24 on dev (branch fix/equal-entries-fixed-order).** It showed itself as a failed saved-answer check in CI on a change with no app code (the analytics report's "tickets by room" list came back in another order). Three lists now order equal entries by name in the app: analytics report rooms by completion, analytics report tickets by room (top 10), NABH per-type table. Proven first by test/integration/equal-entries-order.int.test.js (rooms created in the other order gave the other answer). The saved-answer test no longer re-sorts anything itself; all saved answers are unchanged.
- **R13 The NABH report calls a score "Excellent — exceeds NABH expectations" (90%+) and "Good — within NABH benchmarks" (75%+) with no source for those numbers.** Found 2026-12-23 while planning vacant rooms. No NABH document for these thresholds was found; the wording could be read as an official grading.
  - Where: nabh.js:386-389 (PDF); admin-nabh.html:257-260 (screen).
  - Owner decides the wording (for example plain "90% or more of scheduled rounds done"). Not changed by the vacant-room work: that only adds a separate, labelled "excluding vacant rooms" figure beside the score.
  - misleading wording · Confirmed (text read in the code)

  - **Fixed 2026-12-24 on dev (branch fix/nabh-score-wording; the owner left the wording to engineering judgment).** The two labels now state the figure: "Excellent: 90% or more of scheduled rounds done" and "Good: 75% or more of scheduled rounds done", on the screen and in the PDF. The score itself and the two lower labels are unchanged. Test: test/nabh-wording.test.js.
- **R14 ✔ The daily cleaning trend files every cleaning done before 11:00 am India time under the previous day.** The dashboard's "Cleaning Activity" chart and the PDF report's "Cleaning Trend (Daily)" group by `DATE("cleanedAt" AT TIME ZONE 'Asia/Kolkata')`. The column holds UTC without a zone, so PostgreSQL reads the stored UTC time as if it were India time and moves it 5½ hours the wrong way. Found 2026-12-23 in a test PDF: seven cleanings at 10:00–11:20 on 17 Sep showed as 6 on 16 Sep and 4 on 17 Sep. Proven on a UTC database (production's setting): `DATE(TIMESTAMP '2026-09-17 04:30' AT TIME ZONE 'Asia/Kolkata')` gives 2026-09-16; the India date is 2026-09-17. Totals are right; only the day is wrong. Morning rounds are the ones affected.
  - Where: analytics.js:481-484 (`/analytics/cleaning-trend`); reports.js:599-604 (PDF).
  - Fix: `("cleanedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata'`. The saved answers `cleaning-trend` and `pdf-report-data` will change, on purpose.
  - wrong data · Proven (SQL result above)
  - **Fixed 2026-12-23 on dev (branch fix/cleaning-trend-india-day).** Proven first by test/integration/cleaning-trend-day.int.test.js (3 of 5 cleanings of one India day were filed on the day before). Both queries now read the column as UTC before moving to India time, which also ends their dependence on the database's time zone (R11) for these two. Saved answers `cleaning-trend` and `pdf-report-data` changed on purpose: days moved; the 14-day chart total went from 85 to 89 because 4 early-morning cleanings on the first day of the window used to fall outside it.
- **R15 The PDF report prints the arrow in location names as `!'`** ("Floor 1 !' Room 01" instead of "Floor 1 → Room 01"): the PDF's built-in font has no arrow character. Found 2026-12-23 in the same test PDF.
  - Where: reports.js `locationLabel` (section 6, Location Activity; also Problem Locations).
  - Fix: use a character the font has (for example "›" or "-").
  - cosmetic · Confirmed (seen in the PDF)

  - **Fixed 2026-12-24 on dev (branch fix/pdf-arrow).** The PDF report writes "Floor 1 > Room 01". `test/pdf-text-characters.test.js` scans all three PDF files for any character the built-in font lacks (it failed first on this arrow). Saved answer `pdf-report-data` changed on purpose (the room names).
- **R16 One Analytics report request with a very long date range could freeze or crash the app for every hospital.** `GET /analytics/report` checked only that "from" is not after "to", then loaded every cleaning record of the period and looped every room over every day on the one thread all hospitals share (from=0001-01-01: about 740,000 days). The heatmap had a 90-day cap; this route had none. The page's own date picker also allowed any range, and an error answer made the page fail (it read `data.period` without a check). Found 2026-12-24 (master audit).
  - Where: analytics.js:1055 (range check), 1170 (all dates), 1213 (rooms × days); admin-analytics.html:396-400, 444-446.
  - **Fixed 2026-12-24 on dev (branch fix/analytics-report-range-cap).** The route refuses a period over 366 days ("Choose a period of up to 366 days."), as the attendance report does; the page says the same before asking, and shows the server's message instead of failing. All presets ("This Year" included) stay inside the cap. Proven first by test/integration/analytics-report.int.test.js (367 days and a 26-year range were answered 200). Saved answers unchanged.
  - scale / blocks every hospital · Fixed
- **R17 Report data swallows errors.** gatherReportData (ticket groups, attendance, shift progress, overdue) and employee-days.js (`.catch(() => cleaning.length)`, `.catch(() => [])`) turn a failed query into an empty or partial section with nothing logged (rule 9).
  - wrong data, silent · Confirmed (found while fixing R9, 25 Dec)
  - **Fixed 2026-12-25 on dev (PR #199).** A failed report section is logged with the redacted reason (lib/redact.js) and stays empty as before; the three older report routes in the same file log the same way. Test: test/integration/report-errors-logged.int.test.js.
- **R18 The attendance PDF still loads every row of the period with all columns** (GET /attendance/report/pdf), the heavy shape M25 removed from the screen and the CSV.
  - memory on long periods · Confirmed (found while fixing A6, 25 Dec)
  - **Fixed 2026-12-25 on dev (PR #198).** The attendance PDF reads only workerId, date and status per row, like the screen and the CSV. Test: test/integration/attendance-pdf-lighter.int.test.js.
- **R19 The Employee 360 page does not say that its day-by-day cleaning list stops at the most recent 500.** The PDF and the API say it; the page shows "Total records 520" next to a list of 500.
  - display · Confirmed (found while fixing R8, 25 Dec) · Owner question: a one-line note, or remove the 500 limit?
- **R20 Photo counts scan every hospital's photos.** The image counts on reports (analytics.js top workers, the Prisma _count on records in analytics, cleaning, NABH and super admin lists) group the whole CleaningImage table before joining this hospital's records. The numbers are right; the cost grows with all hospitals together.
  - **Fixed for the top-worker counts on dev (PR #213):** counted for this hospital's records only, numbers unchanged (golden). Prisma's own _count elsewhere is generated by Prisma and left as is.
- **R21 One heavy report slows other hospitals' requests.** The heavy-report gate (PR #114) limits how many run, but the one running is computed on the same Node thread: another hospital's dashboard took about 1.4-2.1 s instead of 114 ms while it ran (dev PC). Moving heavy reports out of the web process is a design step for the scale move.
  - performance under load · Measured (test/integration/noisy-neighbour.int.test.js, 25 Dec)
- **R22 A failed logo fetch for the PDF report is silent** (reports.js loadOrgLogoBuffer, catch returns null): the PDF has no logo and nothing is logged (rule 9).
  - **Fixed 2026-12-25 on dev (PR #221).** Logged; the PDF comes out without the logo (a logo sharp cannot convert used to fail the whole report). Test: test/report-logo-failure-logged.test.js.

## G. Super admin

- **G1 Super admin forms fail or drop settings.**
  - Creating a worker with no email fails.
  - A second worker saved with no employee ID fails as "Duplicate".
  - Creating a hospital with no email fails.
  - Attendance mode, weekly offs and NABH on the create form are dropped, so the hospital starts as "basic".
  - Where: superadmin.js:43-53, 445, 511, 545-547; superadmin-dashboard.html:973-984, 1246-1248.
  - blocks work · Confirmed
  - **Fixed 2026-12-25 on dev (PRs #135, #136).** The create route takes what the New Organization form sends (an empty e-mail = none; attendance mode, weekly offs, thresholds and NABH stored as chosen). The worker form accepts no e-mail, and an empty employee ID is stored as none, so a second worker without one is no longer "Duplicate". Tests: test/integration/superadmin-create-hospital.int.test.js, superadmin-worker-form.int.test.js.
- **G2 Admin and super admin logouts are never recorded (400 error).**
  - Where: public/js/app.js:259, 265.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (branch fix/admin-logout-recorded).** logout() and logoutSA() sent "Content-Type: application/json" with no body, which the server refuses; they now send no content type (as the supervisor logout always did), so the logout is recorded and the sign-in session closed. app.js v26 on every page. Proven first by test/frontend-logout.test.js (runs app.js in a fake browser).
- **G3 The Admins/Supervisors table always shows "—" for Organization.**
  - Where: superadmin-dashboard.html:1095.
  - cosmetic · Confirmed
  - **Fixed 2026-12-25 on dev (PR #215).** The table shows each user's hospital. Test: test/superadmin-user-org-column.test.js.
- **G4 ✔ The AI cost on the super admin dashboard is 1000× too high.**
  - Where: ai.js:585-586.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #184).** The cost is saved per million tokens. Test: test/ai-cost.test.js. Rows saved before keep their 1000x cost, so this month's figure stays too high until January (owner: leave or correct later).
- **G5 Day-1 gap: with floor check-in on (the new-hospital default), a supervisor cannot do the first floor check-in until a work shift exists.** The check-in waits for the supervisor's own attendance, which needs an active work shift; a new hospital has none and nothing asks for one.
  - blocks day 1 · Found by the onboarding journey test (PR #227) · Owner question: add an "Add a work shift" step to the checklist?
  - **Fixed 2026-12-25 on dev (PR #230):** the checklist shows "Add a work shift" when floor check-in is on, done once the hospital has an active work shift. Owner question: show it in "advanced" attendance mode too (worker QR self-attendance also needs a work shift)?
- **G6 The owner's actions inside a hospital are written to its audit log as "admin", and entering a hospital leaves no record (master audit M34).**
  - audit readiness · Owner question: record the entry once per sign-in, or once every N hours (it touches the sign-in check)?

## U. Screens (UI)

- **U1 ✔ The profile picture circle and role badge are invisible.** The colour `--accent` is used but never defined, which leaves white text on a near-white background.
  - Where: css/design-system.css:210, 230, 245, 247.
  - cosmetic · Confirmed
  - **Fixed 2026-12-25 on dev (branch fix/accent-colour-defined).** A new check (test/css-variables-defined.test.js) found five more names used but never defined: `--bg-secondary` (AI answers' code blocks), `--surface-2` (report signatories box), `--radius-md`, `--text-primary` (home page), `--text-secondary` (privacy and terms pages). All six now point at existing tokens (`--accent` = the dark teal), so dark mode follows. design-system.css v18 on every page.
- **U2 ✔ The supervisor attendance page loads older copies of the shared app.js and CSS.** It uses `?v=19` and `?v=16`, while the other pages use v23 and v17. After a deploy it can run day-old shared code against new page code, and phones download the same files twice. admin-employee.html also uses app.js v19.
  - Where: supervisor-attendance.html:13, 368; admin-employee.html:167.
  - wrong data risk · Confirmed
  - **Settled 2026-12-24 (branch fix/shared-file-versions-in-step).** Three pages asked for an older number of a shared file: supervisor-attendance (design-system.css v=16, others v=17), admin-locations (qr-card.js v=17, print page v=19) and supervisor-tickets (outbox.js v=1, others v=5). The file content is the same whatever the number, so nothing looked wrong yet, but the next change to those files would have left these pages on the old copy on some phones. All three now match, and `test/shared-file-versions.test.js` fails when any page falls out of step.
- **U3 The two phone caches delete each other, so the "you are offline" page is never stored.** Module pages register two service workers (`/sw.js`, cache `kodspot-v91`, and `/{org}/{mod}/sw.js`, cache `kodspot-hk-v10`). Each one, when it starts, deletes every cache except its own. Measured 2026-12-06 in the phone test after a supervisor visit: neither cache holds `/offline.html`. A supervisor who opens a page with no network sees Chrome's own error page instead of ours. Not a slowness or storage cause: total app storage was 950 KB. Both precache lists are also out of date (app.js v23/v21, CSS v16).
  - Where: public/sw.js:4-36; src/routes/pages.js:150-170; js/app.js:1420, 1486.
  - offline · Traced and measured, no failing test yet
  - **Fixed 2026-12-28 on dev (PRs #191, #192).** One service worker per module page, each deleting only its own old caches, its pre-load list following the pages; the supervisor scan and cleaning screens open with no network for rooms opened online since the last sign-in (M9). Checked on the 2 GB Android emulator: three rooms recorded with the network cut, each sent once (e2e/tests/android-offline-rooms.spec.js). Tests: test/one-service-worker.test.js, test/offline-screens-worker.test.js, test/frontend-kept-answers.test.js, e2e/tests/offline-rooms.spec.js.
- **U4 On a slow network, a worker ticked on the cleaning screen can be unticked again.** The screen loads the worker list when it opens, and again when the supervisor picks the round. Both loads redraw the list; when they overlap (slow 3G), the later one wipes ticks made in between. The supervisor then gets "Please select at least one worker" and ticks again. Nothing is saved wrongly. Seen 2026-12-07 in the old-phone test (CPU 6×, Fast 3G): worker ticked after choosing General, list redrawn, submit refused.
  - Where: public/supervisor-clean.html:381 (load on open), :96 (load on round change), :392 and :483 (list redrawn without keeping ticks).
  - cleaning · Seen in a test, cause traced; intent check and failing test still to do
  - **Fixed 2026-12-07 on dev.** Proven first by e2e/tests/worker-ticks.spec.js (failed 3 of 3 on CPU 6× + Fast 3G). Intent: reloading the list per round is deliberate (roster per round); losing ticks was not. Fix: the screen remembers each tick/untick the supervisor makes and every redraw keeps them; untouched workers still follow the "present" pre-tick.
- **U5 On a phone with full memory, opening the camera can make Android close Chrome, and the cleaning screen starts again empty.** While the camera app is open Chrome is in the background, and Android's memory manager may close it. Back from the camera, Chrome reloads the page: photos already added, ticked workers and the new photo are gone. Proven 2026-12-07 on the 2 GB Android emulator (memory filled, camera opened twice): `lowmemorykiller: Kill 'com.android.chrome' … low watermark is breached`. Likely part of the "app makes my phone slow / loses my work" complaints.
  - Where: supervisor-clean.html (photos and ticks only in page memory); same for the complaint and ticket photo screens.
  - blocks work · Proven on the emulator (Chrome killed); the reload losing the form follows from the code
  - **Partly fixed 2026-12-07 (P2):** records already submitted are kept on the phone through a Chrome kill. The unsent form (photos taken, ticks) is plan P1.
  - **Fixed 2026-12-07 on dev (P1).** The cleaning form (photos, ticks, round, notes) is kept on the phone as it is filled and restored when the page reloads (same India day, up to 12 h); cleared once saved. Proven by e2e/tests/cleaning-draft.spec.js (failed before: 0 photos after reload) and on the 2 GB Android emulator (camera opened, Chrome force-stopped, room reopened: photos and ticks back). Complaint and ticket photo screens not covered yet.
- **U6 ✔ The "waiting to send" note covers the middle of the cleaning screen's Submit button.** The outbox note was fixed 14 px above the bottom of the screen, exactly over the sticky Submit bar of the cleaning screen (and the sticky Save bar of the Attendance screen), at every scroll position. The sides of the button still worked; tapping the middle opened the waiting list instead. Shows whenever something waits on the phone (a room from P2, or a floor check-in). Found 2026-12-23 by the floor check-in phone test (screenshot: note over Submit).
  - Where: public/js/outbox.js showBadge; supervisor-clean.html .submit-section and supervisor-attendance.html .att-submit-bar (position:sticky; bottom:0).
  - Fixed on dev (branch fix/outbox-note-covers-submit, outbox.js v3): the note floats above the sticky bars, and a spacer lets the last content scroll out from under it. Test: e2e outbox-note.spec.js (failed before: the middle of Submit hit the note). cosmetic/blocks work (minor) · Fixed
  - **Not fully fixed, corrected 2026-12-23 (branch fix/outbox-note-at-page-bottom, outbox.js v5).** The fix above assumed the Submit bar stays at the bottom of the screen. It does not (U7), so with the form scrolled to its very end Submit came to rest inside the room left for the note, exactly under it. Seen in the local phone suite (screenshot: note on Submit); the old test caught it only when the worker list had loaded before it scrolled, and the pages' smooth scrolling made it check mid-scroll. Now the note sits in its own 56 px strip at the very bottom and the page ends above it. New test in e2e outbox-note.spec.js checks the fully loaded form at rest (failed before: Submit on screen and under the note).
- **U7 The Submit and Save bars are written to stay at the bottom of the screen, but they never do.** `position:sticky; bottom:0` is set on the cleaning screen's Submit bar and the Attendance screen's Save bar, yet `design-system.css` gives both `html` and `body` `overflow-x:hidden`, which makes the body a scroll box that never scrolls, so the bars simply sit at the end of the page. Supervisors must scroll to the end to submit. Found 2026-12-23 (screenshot of the cleaning form at the top: no Submit visible).
  - Where: css/design-system.css:106-124 (`html`, `body`); supervisor-clean.html:49; supervisor-attendance.html:88.
  - Owner decides: make them stick (then the waiting note must move above them; the U6 test will say so) or remove the unused sticky rule. Belongs with the design-system work (IMPROVEMENTS U1–U7).
  - cosmetic/extra scrolling · Confirmed (seen in the browser)

## I. AI assistant

- **I1 "Best Performers" and worker ranking load every cleaning record the hospital has ever had, which can run the server out of memory.**
  - Where: ai.js:1411-1414.
  - crash · Likely
  - **Fixed 2026-12-25 on dev (PR #183).** The ranking is counted in the database in one grouped query, as /analytics/workers does. Test: test/integration/ai-worker-ranking.int.test.js.
- **I2 Capped numbers are shown as totals.** For example "20 this week", 20 open tickets, 200 cleanings, 30 late.
  - Where: ai.js:744-756, 1118, 1458-1464, 1586-1612, 1755-1822.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #203).** Totals are counted in the database, not taken from capped lists. Test: test/integration/ai-capped-totals.int.test.js.
- **I3 The AI's completion % counts raw records, can go above 100%, and disagrees with the dashboard.**
  - Where: ai.js:956-961, 1289-1326.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #204).** The completion % uses the dashboard's rule (each scheduled round done counts once). Test: test/integration/ai-completion-rate.int.test.js.
- **I4 Questions about "yesterday" or "Monday" get today's data, and "attendance for yesterday" answers "worker not found".**
  - Where: ai.js:864-926, 1847-1849.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #185).** A question naming another day (yesterday, a weekday, a date) gets that day's summary; unknown names still get "couldn't find". Test: test/ai-past-day-questions.test.js. A weekday asked on that weekday means last week's (extractDate's rule since 47dddb7); a range ("since Monday") gets that one day (I9).
- **I5 Asking about "Ramesh Kumar" can show "Ram".**
  - Where: ai.js:1652-1657.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #186).** A full name counts only as whole words, and the longest matching name wins. Test: test/ai-name-match.test.js.
- **I6 "Dec 28" asked in January looks at next December.**
  - Where: ai.js:1688-1692.
  - wrong data · Confirmed
  - **Fixed 2026-12-25 on dev (PR #188).** A date without a year means the most recent such India day, never one ahead. Test: test/ai-date-year.test.js.
- **I7 If a Gemini "Pro" model is set, every AI-written answer fails.**
  - Where: ai.js:227-234, 344-351.
  - blocks work · Likely
  - **Fixed 2026-12-25 on dev (PR #205).** Pro models refuse a thinking budget of 0, which every request sent; Pro models no longer get it. Test: test/ai-gemini-pro.test.js.
- **I8 The Clear chat button is hidden after a page reload.**
  - Where: admin-ai.html:548.
  - cosmetic · Confirmed
  - **Fixed 2026-12-25 on dev (PR #187).** The Clear check runs after the saved chat is put back. Test: test/ai-clear-button.test.js.
- **I9 AI questions still routed wrongly.** Naming today's own date ("status on Dec 25" asked on 25 Dec) gives no summary; the suggestion chip "Show attendance summary this week" goes to today's operations summary; a question asking for a range ("since Monday") gets that one day; "attendance of workers yesterday" still says "couldn't find".
  - wrong answer · Confirmed (found while fixing I4, 25 Dec)
  - **Three of four parts fixed 2026-12-25 on dev (PR #202).** Status questions naming today's date get today's summary, the attendance chip gets the attendance answer, and "attendance of workers <day>" gets that day. Still open: a range ("since Monday") gets one day (owner question). Test: test/ai-routing-followups.test.js.
- **I10 The AI supervisor-activity data asks Prisma for supervisorId "not null" on a required field**, the same refused query as R9 (ai.js fetchSupervisorsData).
  - wrong answer · Confirmed in the code (schema: CleaningRecord.supervisorId is required)
  - **Fixed 2026-12-25 on dev (PR #200).** The refused filter is removed. Test: test/integration/ai-supervisor-activity.int.test.js.
- **I11 The AI routes log raw error messages** (ai.js: SQL handler, context build and chat errors log err.message or the error object). A raw message can echo query values; the rest of the app logs the redacted reason (lib/redact.js).
  - **Fixed 2026-12-25 on dev (PR #218).** Logs and the two error alerts use the redacted reason. Test: test/ai-logs-redacted.test.js. Still open: the prompt-injection and high-token alerts include the first 100 characters of the question (owner question).

## P. Production versus dev review, 28 Dec 2026

The owner's first minutes of testing dev by hand found a missing logo on a room QR card and a room
scan that said "location not found", while every automated check passed. A review compared
production (`main`) with `dev` for every role and everyday flow: 57 findings, 53 confirmed by a
second reviewer. Why the checks missed them: tests call the API directly, sign in seconds before
they look, use one hospital per browser, never read the QR card a person prints, and never keep a
page open while something changes. `e2e/tests/dev-journey.spec.js` (#253) now does the everyday
job on the real screens, after every dev deploy too.

**Fixed on dev** (each with a test that failed first):
- #253: the after-deploy check works in a robot hospital (demo-robot-hospital), and does one everyday
  journey: logo, QR card read as a picture, camera scan of that card, a round with a photo, a visitor.
- #254: a round the office refuses can be **opened again** with its photos (production kept the form);
  records of a suspended hospital wait instead of failing for good; Attendance reopens the floor last opened.
- #255: a room QR of another hospital says whose it is (phone camera and in-app Scan; both versions
  used to send it to the phone's own hospital and say "not found"); a supervisor page of another
  hospital asks to sign in; floor posters link to their own hospital and the signed-in supervisor's
  button makes the floor check-in; "today" on the Scan screen is taken when used; the camera falls
  back to the second QR reader when the phone's own one fails.
- #256: photo addresses last as long as the sign-in (dev's 6-hour photo pass made the QR card's logo
  disappear on a page left open); the Locations card reads the logo when the card is made; a replaced
  logo file is kept (screens holding its address show the old logo, not nothing); the owner inside a
  hospital gets its attendance mode, modules and logo (QR posters were wrong); an admin page keeps
  the hospital it was opened for when the owner enters another one in a second tab; the owner's edit
  form no longer writes back old contact details.
- #257: Analytics and the NABH screen for 31 days or less are no longer held by the heavy-report
  queue (H40 L4); the dashboard's night tile, the AI and the PDF count a night round like the room
  board (N5 follow-up); the PDF says "No round has started yet today"; cut lists say they are cut (H18);
  line breaks count once against text limits; the refused-SVG message is shown in production mode;
  the root service worker pre-loads the current files.

**Open: the owner decides**
- P1. Worker QR attendance marks saved offline are sent whenever the page next opens, even days
  later, and count for the day they arrive (D3). On release day, marks stuck on phones by production
  would be sent at once. Proposal: drop marks not from today (India date).
- P2. The owner's Settings (inside a hospital) asks "Your password"; the owner signs in with the admin
  key, which is refused there. Proposal: accept the admin key for the super admin.

**Open: listed, not fixed** (same in production unless marked "dev")
- P3. Night round: a vacant room is judged at midnight, not when the round starts (dev).
- P4. A cleaning draft started before midnight on a night round is dropped just after midnight (dev).
- P5. Guest review link lives 30 minutes and the status tracker 1 hour, so guests rarely review;
  auto-accepted fixes show as "Guest Confirmed".
- P6. A nurse's second report from the same floor is filed as a guest complaint.
- P7. An alert for a ticket another supervisor picked up opens "Ticket not found"; "guest rejected"
  alerts stay unread after the ticket is fixed again.
- P8. (largely fixed in PR #264, see Q1, Q12; the rest is Q20) One device with two roles or hospitals (owner testing, agency supervisors): photos, logo, name,
  attendance mode and offline choices can follow the other sign-in; one sign-out ends both; an admin
  of A on B's admin address prints A's cards under B's name.
- P9. Changing a hospital's address code (slug) breaks printed login cards and installed apps, with no warning.
- P10. The owner's rename or deactivation of a supervisor does not update their attendance record.
- P11. Entering a suspended or just-restored hospital shows it empty (since PR #264 its screens say "This hospital is not active").
- P12. The photo gallery stops at 200 cleanings a day; the "vacant now" list at 500; neither says so.
- P13. (fixed in PR #264, see Q2) "Print QR" does nothing when the hospital or admin name has a character outside Latin-1
  (curly apostrophe, Devanagari).
- P14. A room name containing "%" stops the cleaning screen (the name is decoded twice).
- P15. Visitor and worker QR pages share a fixed limit of 300 calls a minute per address (one
  hospital Wi-Fi), not settable in .env (dev).
- P16. Locations cards opened in the 24 h before the release keep the old printed address until reloaded.
- P17. Tests: `first-login-password-change.int.test.js` depends on test order.
- P18. Tests: old-phone.spec.js "first photo shown well before the last is ready" compares two times measured
  on a shared CI machine: same code 2.3-2.7 s of 5-6 s in the dev deploys, 3.7-5.4 s of 6-9 s in three runs
  of a docs-only PR on the evening of 28 Dec (slow runners). Not an app change; the check needs a sturdier measure.

## Q. Owner's hands-on review, 29 Dec 2026

The owner tested dev by hand (Demo Night Hospital; laptop Chrome, the installed app, an Android
phone) and reported 11 issues and one idea. A code read confirmed all of them; production has all
except Q5 (vacant rooms are new on dev). Looking for the same kinds of problem elsewhere added
Q12-Q16. All were fixed in one run on dev (PR #264), each with a test that failed first. Details of
the three security items (Q1-Q3) are in the owner's private notes until production is fixed.

**Fixed on dev (PR #264)**
- Q1. (issues 1-3) Two accounts in one browser (super admin, hospital admin, supervisor, also the
  installed app next to a browser tab) replaced each other. Now: each has its own sign-in; "Enter"
  marks one tab; a page keeps the account it was opened with and stops, saying why, when another
  takes its place; sign-out and an expired sign-in end only themselves; the server refuses a
  request whose hospital does not match its sign-in. Tests: `sign-ins-separate-page.test.js`,
  `sign-in-walls.int.test.js`, `two-accounts-one-browser.spec.js` (the owner's own steps).
- Q2. Print QR opens the print page like every other menu link (`qr-print-open.test.js`). Also fixes P13.
- Q3. The super admin's sign-out is completed on the server. It ends that sign-in and older ones
  of the account; a newer sign-in on another device stays. Hospital accounts: see Q17.
- Q4. (issue 9) Attendance photo: "Select Image" is gone, the photo comes from the live camera
  only. A camera that does not start says why, with "Try again" and "No photo: give a reason"; the
  reason is saved in the attendance note and shown in the admin's daily list. A repeated photo is
  flagged (also the same worker's photo of another day), not refused.
- Q5. (issue 4) Room Status: a room empty now carries a "Vacant now" mark beside its cleaning
  colour; the line above the board is a colour key. Completion counting is unchanged.
- Q6, Q7, Q13. (issues 5, 10) Records show date and time in India time everywhere (`App.fmtWhen`).
  My Work lists records under their working day or night ("Night of 28 Dec"). Found on the way: in
  My Work's 7 and 30 day views every day heading was one day early.
- Q8. (issue 6) "Export PDF" asks for the period (today, yesterday, 7 days, 30 days, own dates);
  the full report refuses more than 366 days.
- Q9. (issue 7, option A) The admin menu is drawn at once from what the hospital had on the last
  page and no longer moves; it always fits: the page measures the row on each computer (fonts
  differ) and uses a tighter row or the menu button when it does not fit. `admin-menu-fits.spec.js`
  checks all 13 links at nine widths and with a wider font.
- Q10. (issue 8) A message closes on a tap, sits below the top bar, and a new-ticket message opens
  the bell list.
- Q11. (issue 11) The "Employee Work Shift" box follows the theme, is full width and easy to tap.
  Its empty choice no longer says "Unassigned" (it never saved that): "Same as this page: <name>".
- Q12. Each page asks for the hospital's mode and modules, and shows photos, with its own sign-in.
- Q14. No browser pop-ups are left: the app's own dialog, or a message on the page (guest review).
- Q15. Phone pages: no text under 0.72rem on the supervisor's attendance (one counter label
  0.7rem), tickets and My Work pages, the visitor's scan page and the worker's attendance page
  (63 places); the lists that select boxes open follow the theme. The cleaning page's five small
  texts are left: see Q23.
- Q16. A super admin sign-in with no hospital chosen is served on its own paths only. Before, of
  169 signed-in hospital paths 74 answered "Internal server error" and one export crashed while
  holding the heavy-report gate; none wrote into a hospital. Now all answer "Choose a hospital first".
- Part of P8: an admin on another hospital's address is taken to their own hospital's address.

**Open: found during the fix, the owner decides**
- Q17. Sign-out of hospital accounts (admin, supervisor) on the server: the way chosen for the
  super admin (Q3) would also sign out colleagues where one login is shared by several people.
  Ending exactly one device needs each sign-in recorded on the server and looked up on every
  request. The owner decides (private notes).
- Q18. Cleaning, vacant-room and ticket photos ask the phone for its camera (`capture`), which
  Chrome on Android honours; on a laptop a stored file can be chosen. An in-page camera like the
  attendance one would close that, but it uses more memory on old phones than the phone's own camera.
- Q19. The worker's own QR attendance (`/a/<code>`, live camera only) still compares a photo with
  other workers' photos only. Left as it is: marks saved offline are sent again later (P1) and
  would be flagged wrongly.

**Open: listed, not fixed**
- Q20. Rest of P8: an admin and a supervisor of two different hospitals signed in on one device
  share the kept hospital name, logo and address, and one kept photo pass.
- Q21. "Open link in new tab" inside a hospital the super admin entered opens the super admin's
  dashboard, or, with a hospital admin signed in on the same browser, opens as that admin (only
  the tab where "Enter" was clicked is inside the hospital; "Duplicate tab" keeps it).
- Q22. The dashboard's Room Status date box starts on the device's own date, not India's (a device
  set to another time zone, around midnight).
- Q23. Cleaning page: five small texts (worker number, worker and photo counts, "Present" and
  "Rostered" marks, 0.62-0.68rem) are left as they are. Raising them moved the page's height by a
  few pixels, and the "waiting note never covers Submit" check (U6) depends on that height while
  the worker list is still loading. To be done with U7 (the Submit bar that does not stay at the
  bottom), where the note's place is decided.

**Notes from the review (no change needed)**
- The message in Q10 covered only the top bar (menu, bell, profile), not the whole screen.
- Long reports already run one at a time per hospital (H40), so exports cannot pile up. The other
  export buttons already send the page's own dates.
- "Select Image" arrived on 16 Jul 2026 (commit 49fda45) with camera retry code; the commit gives no reason.
- A web app cannot prevent a photo of a photo or of a screen, a laptop browser, or a fake-camera
  app: it can only make it harder and flag repeats.
- "Partial" for a room with one vacant round is correct: its other rounds are still required.

## W. Owner's workflow review, 30 Dec 2026 (one day: owner, admin, supervisor)

The owner scanned a room first on dev (floor check-in on), took the attendance selfie and only on the
cleaning screen read "Floor check-in needed". Five read-only code reviews followed. "Traced" = read in
the code, not yet proven by a test (prove before fixing, rule 0). Decisions are the owner's.

Fixed on dev:
- **W1 A room's card on the Scan screen did not say that the floor check-in was missing.** The selfie there is the day's attendance (and clock-in), not a floor check-in; the cleaning screen was the first place to say so. Fixed (PR #265): the card shows "Not checked in on <floor> yet" with what to scan. Tests: scan-room-check-in-hint-page.test.js, e2e floor-check-in.spec.js (room first).
- **W2 A cleaning round was called a "shift" in texts supervisors and admins read** (cleaning refusals, "Missed Shifts", "Shift Breakdown"), the floor poster was called an "attendance QR" in Settings, the Settings help did not say what the supervisor sees, the refused-duplicate text pointed to "Settings" (the switch is in Cleaning Settings), and the roster page said "selfie required" in basic mode. Fixed (PR #266): texts only.

Open, traced (prove with a test first):
- **W3 The supervisor's own staff record can be pre-ticked under "Workers Present" on the cleaning form.** The floor's present list has no staff-type filter; a supervisor who marked attendance at the floor's poster is on it. Belongs with R7 (do supervisors clean too?). Where: attendance.js present-workers; supervisor-clean.html loadWorkers.
- **W4 The roster page's own scanner starts a roster on a scanned room, not on its floor.** The cleaning screen reads the floor's rosters, so those workers would not show as "Present" there. Where: supervisor-attendance.html resolveQrAndStart.
- **W5 The grey "Rostered" badge on the cleaning form asks by cleaning round, while rosters are kept under GENERAL.** With a round chosen the badge would not show. Where: supervisor-clean.html loadWorkers; duty-roster.js floor-workers.
- **W6 A clock-in with no clock-out leaves the day without hours, and nothing lists who is still clocked in.** A later recalculation of that day stores the work shift's end as the clock-out, with no mark that it was assumed. Where: attendance-calc.js (virtual OUT).
- **W7 A worker marked Present with a written reason in place of a photo gets no clock-in** (the photo upload makes it); the supervisor's own mark does. Where: attendance.js photo route; supervisor-attendance.html.
- **W8 Grace minutes do not reach the stored late figures:** "late" counts any minute after the work shift's start. Where: attendance-calc.js (isLate is not saved); employee-days.js.
- **W9 At clock-out a person's hours are judged against their assigned work shift or the hospital's default, not the work shift saved on that day's attendance** (a supervisor picks one on the Scan screen; the linked staff record has none). Where: time-punch.js; attendance-calc.js.
- **W10 The first floor check-in waits for the supervisor's own attendance on the Scan screen only;** with "a room's QR counts", the check-in made by submitting a room carries no selfie, also under "Every floor". Where: floor-check-ins.js; cleaning.js.
- **W11 Three routes for corrections have no screen:** wrong worker (correct-worker), a worker's work shift for the day (worker-shift) and PATCH attendance. A supervisor's Save records no old values in the history.
- **W12 A late cleaning shows "Late" in Cleaning Records but not on the dashboard's photo cards or in Room History; a flag sends the supervisor no notice.**
- **W13 The AI assistant is given cleaning rounds as "shifts" with no explanation, and no work shifts, clock times or floor check-ins,** so staffing advice can read a round as a staff shift. Where: ai.js prompts.
- **W14 Columns named "Round" / "Cleaning Round" on the attendance and employee screens show the attendance bucket** (usually GENERAL), not a cleaning round. Where: employee-days.js cleaningShift; admin-attendance.html; admin-employee.html. The cleaning CSV's "Shift" column is the round (renaming a CSV column may break a hospital's own sheet: owner).

Owner decisions (recommendations are in the private guide and the 30 Dec answer):
- **W15 Overtime is every minute worked beyond the work shift's expected minutes, with no approval and no lower limit;** coming early counts. In advanced mode, breaks nobody pressed count as work. No pay amounts exist: days, hours and overtime minutes only.
- **W16 A clock-out re-judges the day's status from the hours** (75 % Present, 40 % Half day, else Absent) unless an admin set it. A wrong or early clock-out can turn a supervisor's Present into Half day.
- **W17 "Allow Duplicate Cleaning" is changed outside the Settings page, with no password and no history;** round times can be edited in three places; "Floor check-in before cleaning" and "A room's QR also counts" could be one choice (Off / Floor poster / Any room on the floor); the Settings page does not show the attendance mode that switches four settings off.
- **W18 With "Auto-deduct breaks" off (semi mode), the break was still taken off the hours target.** A plain 9–5 day with a 30-minute lunch showed 8 h worked against 7 h 30: 30 minutes of overtime, and a late start of 30 minutes showed no shortfall. Proven by test (attendance-calc.test.js, 4 failed). Fix built and held as draft PR #267, because it changes hour figures: owner confirms. Advanced mode keeps the old target (its paid-break rule is undecided).
- **W19 Editing a work shift's times or breaks does not refigure past days, but any later recalculation of an old day (a punch or admin edit on it) uses the shift as it is now.** The day keeps no copy of the rule it was judged by. Proposal: a used work shift's times and break rule are not edited in place; a change makes a new version from a date (owner).
- Already listed and still waiting: S2 (the attendance poster in advanced mode), A9 (a supervisor's Save re-saves every worker), A10 (the no-photo reason is asked again; fix held on a branch), G5 (ask for a work shift on the checklist in every attendance mode), N6 (which date a night belongs to), P1, Q19, R7.

## Not reachable today

- **Leave module: no page calls it.** Its code counts Sundays and holidays as leave days, double-deducts overlapping leave, and can accrue twice a month. Fix it before adding a leave page.

## H. Hardening fixes, 25 Dec 2026 (master audit)

Found by the master audit of 24 Dec 2026 or while fixing it; each proven by a test that failed first.

- **H1 Two supervisors marking the same room empty at the same moment were both saved (two open vacancies), and the same offline mark sent twice at once could show as "not saved".** Fixed (PR #127): the mark is saved under a lock on hospital + room with a re-check (as C7); the losing copy of one clientRef gets the saved row. Test: vacancy-same-moment.int.test.js.
- **H2 A late "Patient is here now" ended a vacancy marked after it was pressed** (that vacancy ended at zero length and its rounds counted as missed). Fixed (PR #128): a vacancy that began more than 2 minutes after the tap is left running. Test: vacancy-late-occupied.int.test.js.
- **H3 Phone records were judged late by their photo upload time** (the arrival was taken after the whole upload was read). Fixed (PR #129): the arrival is stamped when the request starts, for cleaning records, check-ins and vacancy marks. Test: outbox-arrival-time.int.test.js.
- **H4 The same cleaning record sent twice at the same moment answered one copy 409 "already cleaned"**, so the phone showed a saved record as not saved. Fixed (PR #130): the clientRef is looked up again before answering 409. Test: cleaning-replay-in-flight.int.test.js.
- **H5 A saved floor check-in sent again could be refused** (check-in switched off meanwhile, or the scan-time check). Fixed (PR #131): the replay is answered first. Test: checkin-replay-first.int.test.js.
- **H6 Three analytics routes no page calls loaded every cleaning record only to count it** (/analytics/locations, /supervisors, /worker-performance; the pattern that ran out of memory on 19 Oct). Fixed (PR #134): counted in the database, answers unchanged. Test: analytics-counts-in-db.int.test.js.
- **H7 The owner's own super admin row could be switched off or tied to a hospital through the user-edit API**, locking the owner out for good. Fixed (PR #137): refused with 400. Test: superadmin-owner-row.int.test.js.
- **H8 "Delete hospital" asked one question that named no hospital, promised a purge that never happens, and could not be undone.** Fixed (PR #138): the page asks for the hospital's typed slug and says what really happens (switched off and hidden, nothing deleted); a deleted hospital can be restored. Test: superadmin-restore-hospital.int.test.js.
- **H9 A "Reset all data" run that failed part way left the hospital locked** (its users got 503, a new run was refused for 10 minutes); no test called the route. Fixed (PR #139): a failed run unlocks the hospital; the route's first test. Test: superadmin-reset-data.int.test.js. Waiting for the owner: keeping the audit log on reset (branch fix/reset-keeps-audit-log, no PR).
- **H10 Permanently deleting an inactive worker erased their attendance, time punches and leave rows** (database cascade). Fixed (PR #141): refused with 409 "stays archived" while such history exists, as for supervisors; cleaning records stay deletable-unlinked as before. Listed for the owner's confirmation. Test: worker-delete-keeps-history.int.test.js.

- **H11 The NABH report loaded a nested room and floor for every record it never read.** Fixed (PR #164): only the columns it reads; the answer is byte-identical (golden). Test: nabh-report-lighter.int.test.js.
- **H12 The attendance report screen loaded every attendance row with all columns.** Fixed (PR #165): rows carry only workerId, date and status; 300 workers x 366 days went from 13.3 s / ~430 MB to 1.4 s / ~71 MB with the same answer bytes. Test: attendance-report-lighter.int.test.js.
- **H13 Visitor pages showed a raw "Unexpected token" parser message when a proxy answered** (deploy gap, empty 502, Wi-Fi sign-in page). Fixed (PR #180): the complaint and nursing forms, the QR attendance mark and the review link read the answer only when it is JSON, otherwise the page's own plain message. Test: visitor-pages-plain-errors.test.js.
- **H14 Visitor complaints were recorded without the sender's address**, so spam could not be traced. Fixed (PR #181): the audit rows keep the address and browser text, as public attendance rows do. Test: complaint-audit-address.int.test.js.
- **H15 Five visitor pages kept their own esc() without the S1 quote fix.** A worker called Ravi "Raju" came back as "Ravi " on the QR attendance page. Fixed (PR #182): each copy escapes " like App.esc. Test: visitor-pages-escape-quotes.test.js.

- **H16 Photo decoding could use most of the app's 400 MB container.** Fixed (PR #189): one decode thread per image and a 50 MP limit for formats other than JPEG (measured: 48 MP PNG 103 -> 46 MB, 256 MP PNG 243 -> 90 MB). Test: image-decode-memory.test.js.
- **H17 The audit log's date filter cut days at UTC** (entries from midnight to 05:30 India time showed under the previous day). Fixed (PR #194): India days on the server and on the page's quick buttons. Tests: audit-log-india-days.int.test.js, audit-log-quick-dates.test.js.
- **H18 The admin vacancy and floor check-in lists ran several queries per row and stopped at 500 rows without saying so.** Fixed (PR #195): a fixed number of queries, and truncated: true when the 500 limit cut the list (pages do not show it yet). Test: admin-lists-batched.int.test.js.
- **H19 A hospital address could take a word the app uses itself** (api, s, a, review, health, ...). Fixed (PR #196): refused on create and on slug change; existing hospitals untouched. Tests: reserved-slugs.test.js, reserved-hospital-slugs.int.test.js.
- **H20 Cleaning notes, late reasons and a guest's rejection note had no length limit on the server.** Cleaning notes and late reasons fixed (PR #197): the same 500 characters the page allows (a line break counts once). Test: cleaning-note-limits.int.test.js. The guest's rejection note fixed in PR #208 (test: review-note-limit-with-photo.int.test.js).
- **H21 A few AI queries filtered by a person's or room's id only.** Fixed (PR #201): every AI query also filters by the hospital (rule 4; the ids came from the hospital's own look-ups, so nothing leaked). Test: ai-hospital-wall.int.test.js.
- **H22 The dev deploy migrated the database without a fresh dump.** Fixed (PR #209): it dumps first and stops if the dump fails. Production needs the same lines at the release (owner OK). Test: infrastructure/test-deploy-script.sh case 10.
- **H23 Only one restore procedure was written.** Done (PR #210): docs/backup-and-restore.md has "restore everything" and "restore one hospital" (SQL checked against the schema in a rolled-back transaction).
- **H24 Nothing tested that one hospital's report burst leaves another hospital working.** Done (PR #211): test/integration/noisy-neighbour.int.test.js (see R21 for the remaining delay).
- **H25 The super admin's organization create and edit answers included the stored (encrypted) AI key.** Fixed (PR #222): left out; nothing read it. Test: superadmin-org-answer-no-key.int.test.js.
- **H26 Exporting personal data left no record.** Fixed (PR #225): attendance CSV/PDF, cleaning CSV, NABH PDF, full report and Employee 360 PDF each write one audit row (who, which export, which period or person); export bytes unchanged.
- **H27 A new hospital's admin had no list of what to set up.** Done (PR #226): a checklist on the admin home (rooms, schedules, posters when floor check-in is on, workers, supervisors, first cleaning), counts only, gone once all are done.
- **H28 Nothing tested setting up a hospital the way the owner does.** Done (PR #227): a browser journey from New Organization through 150 pasted rooms and 40 pasted workers to the first cleaning.
- **H29 In a dead zone only the oldest waiting room said "No network"; the next room saved showed "Sending to the office..." until the network returned.** Found by the 2 GB Android offline check. Fixed (PR #233): every record still waiting is told when sending stops. Test: e2e/tests/phone-outbox.spec.js "no network, two rooms".
- **H30 A hospital Wi-Fi sign-in page answering 200 made the phone drop a waiting room as "Sent to the office".** Fixed (PR #238): a record counts as sent only when the app's own answer names it. Test: e2e/tests/outbox-robust.spec.js.
- **H31 When phone storage failed, the cleaning screen said "queued and will retry automatically" but kept the record only in memory.** Fixed (PR #238): it sends once with one record id kept for the form and says "NOT saved" if that fails; pressing Submit again never makes a second record. Test: outbox-robust.spec.js.
- **H32 Expired cleaning drafts (and their photos) were hidden but never deleted** (they piled up on 2 GB phones). Fixed (PR #238): deleted when a cleaning screen opens. Test: outbox-robust.spec.js.
- **H33 A room saved while another was still uploading waited until the next page opened** ("Sending to the office..." meanwhile). Fixed (PR #238); also found by the release review. Test: outbox-robust.spec.js.
- **H34 A guest complaint or nursing report sent twice (bad network, two taps) made two tickets; a nursing report saved offline was dropped if Chrome closed while sending.** Fixed (PR #237): the phone sends a record id and the server saves it once (new Ticket.clientRef, add-only); the report stays on the phone until its own answer. Tests: complaint-client-ref.int.test.js, nursing-queue-keep-until-sent.test.js, scan-client-ref.test.js.
- **H35 A password the owner set stayed in use for ever.** Changed (PR #237, #241): an admin or supervisor the super admin creates or resets chooses their own password at first sign-in (new User.mustChangePassword, add-only); pages holding such a login go to the login page. Tests: first-login-password-change.int.test.js, first-login-password-page.test.js, frontend-password-change-required.test.js. Owner questions: may the same password be typed again; should hospital admins' resets force it too?
- **H36 A stored value the encryption key cannot read was shown as empty with no trace.** Fixed (PR #235): a fixed placeholder and one log line per process. Open: while the key is wrong, saving any other change to that worker is refused, and emptying the box replaces the stored value.
- **H37 Photo addresses carried the full sign-in key.** Fixed (PR #236): they carry a 6-hour photo-only key that no other API accepts; old cached pages keep working.
- **H38 A night supervisor could not check in on a new floor after midnight** (floor check-in on): the page asked for attendance on the new date only. Fixed (PR #240): yesterday's row counts while its night work shift is still running; only where floor check-in is on. Which date a night belongs to stays N6. Test: floor-check-in-night-gate-page.test.js.
- **H39 The super-admin key login limit could be avoided by changing the e-mail field on each try.** Fixed (PR #240): all admin-key tries from one address share one allowance. Test: login-adminkey-limit.test.js.
- **H40 Load check (new, test/load-check branch): at a busy peak, 10 hospitals with 90 days of history on 2 cores gave multi-second answers, memory up to ~800 MB (limit 400 MB) and a few failed photo submissions (retried by the phone).** Open items: L1 worker/supervisor/room lists counted every hospital's rows (PR #243); L2 the dashboard's worker performance reads the whole history (owner question); L3 memory above 400 MB during report bursts; L4 normal 7/30-day analytics share the 2-at-a-time heavy-report gate with exports; L5 a photo submission waits only 2 s for a database connection under load (500, photo already uploaded); L6 the same whole-table count in GET /cleaning-records and two other places (in progress); L7 /workers sort=cleanings has no tie-break, so pages can repeat or skip a worker.
- **H41 More found in reviews, open:** "Room empty" / "Patient is here now" sends used when phone storage fails count any 2xx as saved and carry no record id; when two copies of a guest complaint race, the losing copy's photos stay in the bucket unused; a nurse who changes the room after a failed send gets "Invalid clientRef" until the form is reopened.
- **H42 Load-check items fixed 28 Dec:** L1 (worker, supervisor and room lists counted every hospital's rows) fixed in PR #243; L6 partly fixed in PR #246 (cleaning list, My Day, super admin worker list; analytics report, NABH, duty roster and work shifts remain); L5 fixed in PR #247 (a photo submission now waits up to 10 s for a database connection, and a busy database answers 503 "try again" instead of 500); L7 fixed in PR #248 (equal workers keep one order across pages). Measured after #243: worker list 3,382 -> 25 ms median, photo submission slowest 5% 37.8 -> 7.3 s, failed submissions 10 -> 1 (10 hospitals, 2 cores).
- **H43 The room history listed the workers of one cleaning in database order** (a saved answer failed once in CI). Fixed (PR #245): name order. Test: equal-entries-order.int.test.js.

## K. Code hygiene (nothing visible to users today)

- **K1 The sign-in check swallowed a failed "last seen" update.** Fixed (PR #219): logged, redacted. Test: test/last-seen-failure-logged.test.js.
- **K2 chainsFor is copied in room-vacancies.js and floor-check-ins.js** (its home would be services/floor-check-in.js).
- **K3 Test hygiene: every app start rewrites QR codes containing - or _ across the whole database** (locations.js migrateSpecialCharQrCodes). On a shared test database this changes other tests' codes; tests should use A-Z and 0-9 codes. Production codes are generated in that form, so nothing changes there.
- **K4 An audit write that fails logs the raw error message** (lib/audit.js), not the redacted reason.
  - **Fixed 2026-12-25 on dev (PR #231):** the redacted reason is logged.

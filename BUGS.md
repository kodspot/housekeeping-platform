# Bug list — 4 Dec 2026

Found by reading the code module by module (7 read-only reviews). Nothing has been fixed yet.
Almost all of these are also on production: dev only adds tests, one hardening fix, the night-date fixes and the demo data.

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
- S2: hardening item. Details are kept privately.
- S9: hardening item. Details are kept privately.
- S10: hardening item. Details are kept privately.
- A3: no weekly-off box ticked → Sunday off. Deliberate default (attendance overhaul, 2 Aug 2026);
  the owner decides what "none ticked" should mean.
- A4: payable Sundays and holidays before joining or after leaving (pay rule).
- A5: no join date → absent before the worker was added (use the creation date instead?).
- A9: the supervisor's Save re-saves every worker's mark (who wins?).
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

**4. Real, but not urgent for the current hospital** (under 100 workers; corrected 2026-12-31: the live hospital has Night times but no place uses them, see Z18):
N1–N5 (night work), A12, A13 (phone set to a non-India time zone), A15 (over 100 workers),
A6, C3, C4, R8 (very large exports or lists).

---

## S. Security (fix first)

- **S1 ✔** Hardening item. Fixed on dev 2026-12-06. Details are kept privately.
- **S2 ✔** Hardening item. Open. Details are kept privately.
- **S3 ✔** Hardening item. Fixed on dev 2026-12-24. Details are kept privately.
- **S4 ✔** Hardening item. Fixed on dev 2026-12-24. Details are kept privately.
- **S5** Hardening item. Fixed on dev 2026-12-24; owner follow-ups open. Details are kept privately.
- **S6** Hardening item. Fixed on dev 2026-12-24. Details are kept privately.
- **S7** Hardening item. Partly fixed on dev 2026-12-24; the rest is left as it is on purpose. Details are kept privately.
- **S8** Hardening item. Fixed on dev 2026-12-06 (with S11). Details are kept privately.
- **S9** Hardening item. Open. Details are kept privately.
- **S11 ✔** Hardening item. Fixed on dev 2026-12-06. Details are kept privately.
- **S12 ✔** Hardening item. Fixed on dev 2026-12-06. Details are kept privately.
- **S13** Hardening item. Fixed on dev 2026-12-25. Details are kept privately.
- **S14** Hardening item. Fixed on dev 2026-12-25; follow-up steps open. Details are kept privately.
- **S15** Hardening item. Fixed on dev 2026-12-25; follow-up steps open. Details are kept privately.
- **S16** Hardening item. Fixed on dev 2026-12-25. Details are kept privately.
- **S10** Hardening item. Open. Details are kept privately.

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
  - **Fixed 2026-12-30 on dev (PR #277), owner decision.** A clock-out pressed "now" counts as the finish only until 6 hours after the day's work shift ended; later the finish time is asked for. Clock times are never in the future and belong to the attendance day; supervisors clock today or yesterday on the single route too. Tests: finish-times.int.test.js, supervisor-finish-times.test.js.
- **A2 Clock-in hours ignore the hospital's default work shift.** It hits every supervisor's own punches: their linked worker never has a work shift, so the result is wrong late/overtime figures or no hours at all.
  - Where: time-punch.js:195-199, 64-78, 513-515, 691-694, 806.
  - wrong data · Confirmed
  - **Fixed 2026-12-24 on dev (branch fix/punch-hours-default-work-shift):** the hours calculation falls back to the hospital's default work shift, as the roster and the attendance QR already did; with no default set nothing changes. Test: `test/integration/punch-default-work-shift.int.test.js`. Stored hours of past days are not recalculated.
- **A3 ✔ "No fixed weekly off" is treated as "Sunday off".** Each worker gets 4-5 extra payable days a month. You can see it on dev: Demo City Hospital is open every day.
  - Where: services/attendance-calendar.js:112.
  - wrong data · Confirmed
  - **Not a defect for the live hospital (owner 2026-12-30):** its staff take their offs on any day and get as many as the month has Sundays, so "days worked + every Sunday" is its pay rule. Kept exactly under the setting choice "As before"; the explicit choice "Flexible offs" shows the offs as offs (PR #278 and the screens PR). Pinned by attendance-month-examples.int.test.js.
- **A4 Payable days include Sundays and holidays from before a worker joined or after they left.** Please confirm this is not an intended pay rule.
  - Where: attendance.js:2021, 2205, 2415, 2846.
  - wrong data · Confirmed in code
  - **Fixed 2026-12-30 on dev for the new counting (PR #278), owner decision:** under "Fixed weekly off days" and "Flexible offs", offs and holidays count only for the days a person was employed. "As before" keeps the old numbers, so no earlier month changes.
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
- **A9 Supervisor "Save" re-saves every worker.** That includes marks made by QR and by the admin (source, marked-by, notes).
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
- **A17 ✔ (30 Dec: the three moving festivals are out of the preset, and the question says so) The "India Preset" puts Holi, Dussehra and Diwali on the same dates every year.** The success message also says "undefined holidays added".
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
  - **Fixed 2026-12-25 on dev (branch fix/cleaning-csv-complete).** The export (no date limit: all history without dates) kept only the newest 5,000 rows. It now reads the records in batches of 2,000 and streams the file, so it is complete and memory stays bounded; the bytes are as before. It counts as a heavy report (one per hospital at a time). Proven first by test/integration/cleaning-csv-complete.int.test.js (5,200 records: 5,000 before).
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
- **C13** Hardening item. Fixed on dev 2026-12-25 (PR #220). Details are kept privately.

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
- **R16** Hardening item. Fixed on dev 2026-12-24. Details are kept privately.
- **R17 Report data swallows errors.** gatherReportData (ticket groups, attendance, shift progress, overdue) and employee-days.js (`.catch(() => cleaning.length)`, `.catch(() => [])`) turn a failed query into an empty or partial section with nothing logged (rule 9).
  - wrong data, silent · Confirmed (found while fixing R9, 25 Dec)
  - **Fixed 2026-12-25 on dev (PR #199).** A failed report section is logged with the redacted reason (lib/redact.js) and stays empty as before; the three older report routes in the same file log the same way. Test: test/integration/report-errors-logged.int.test.js.
- **R18** Hardening item. Fixed on dev 2026-12-25 (PR #198). Details are kept privately.
- **R19 The Employee 360 page does not say that its day-by-day cleaning list stops at the most recent 500.** The PDF and the API say it; the page shows "Total records 520" next to a list of 500.
  - display · Confirmed (found while fixing R8, 25 Dec) · Owner question: a one-line note, or remove the 500 limit?
- **R20 Photo counts scan every hospital's photos.** The image counts on reports (analytics.js top workers, the Prisma _count on records in analytics, cleaning, NABH and super admin lists) group the whole CleaningImage table before joining this hospital's records. The numbers are right; the cost grows with all hospitals together.
  - **Fixed for the top-worker counts on dev (PR #213):** counted for this hospital's records only, numbers unchanged (golden). Prisma's own _count elsewhere is generated by Prisma and left as is.
- **R21** Hardening item. Open. Details are kept privately.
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
- **G2** Hardening item. Fixed on dev 2026-12-25. Details are kept privately.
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
- **G6** Hardening item. Open (owner question). Details are kept privately.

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
- **U7 The Submit and Save bars are written to stay at the bottom of the screen, but they never do.** `position:sticky; bottom:0` is set on the cleaning screen's Submit bar and the Attendance screen's Save bar, yet `design-system.css` gives both `html` and `body` `overflow-x:hidden`, which makes the body a scroll box that never scrolls, so the bars simply sit at the end of the page. Supervisors must scroll to the end to submit. Found 2026-12-23 (screenshot of the cleaning form at the top: no Submit visible). Seen again 30 Dec 2026: when she scrolls to the end before the worker list has arrived, the list then makes the form taller and Submit can rest partly under the "waiting to send" note until she scrolls on (she has to tick workers first, so she is not at Submit yet). The fix is the same: a bar that really stays at the bottom, with the note above it.
  - Where: css/design-system.css:106-124 (`html`, `body`); supervisor-clean.html:49; supervisor-attendance.html:88.
  - Owner decides: make them stick (then the waiting note must move above them; the U6 test will say so) or remove the unused sticky rule. Belongs with the design-system work (IMPROVEMENTS U1–U7).
  - cosmetic/extra scrolling · Confirmed (seen in the browser)

## I. AI assistant

- **I1** Hardening item. Fixed on dev 2026-12-25 (PR #183). Details are kept privately.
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
- **I11** Hardening item. Fixed on dev 2026-12-25 (PR #218); one part open (owner question). Details are kept privately.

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
  hospital gets its attendance mode, modules and logo (QR posters were wrong); one hardening item
  (details are kept privately); the owner's edit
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
- P8. Hardening item. Largely fixed on dev (PR #264, see Q1, Q12); the rest is Q20. Details are kept privately.
- P9. Changing a hospital's address code (slug) breaks printed login cards and installed apps, with no warning.
- P10. The owner's rename or deactivation of a supervisor does not update their attendance record.
- P11. Entering a suspended or just-restored hospital shows it empty (since PR #264 its screens say "This hospital is not active").
- P12. The photo gallery stops at 200 cleanings a day; the "vacant now" list at 500; neither says so.
- P13. (fixed in PR #264, see Q2) "Print QR" does nothing when the hospital or admin name has a character outside Latin-1
  (curly apostrophe, Devanagari).
- P14. A room name containing "%" stops the cleaning screen (the name is decoded twice).
- P15. Hardening item. Open (dev). Details are kept privately.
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
the hardening items are in the owner's private notes until production is fixed.

**Fixed on dev (PR #264)**
- Q1. Hardening item. Fixed on dev (PR #264). Details are kept privately.
- Q2. Hardening item. Fixed on dev (PR #264). Details are kept privately.
- Q3. Hardening item. Fixed on dev (PR #264). Details are kept privately.
- Q4. Hardening item. Fixed on dev (PR #264). Details are kept privately.
- Q5. (issue 4) Room Status: a room empty now carries a "Vacant now" mark beside its cleaning
  colour; the line above the board is a colour key. Completion counting is unchanged.
- Q6, Q7, Q13. (issues 5, 10) Records show date and time in India time everywhere (`App.fmtWhen`).
  My Work lists records under their working day or night ("Night of 28 Dec"). Found on the way: in
  My Work's 7 and 30 day views every day heading was one day early.
- Q8. (issue 6) "Export PDF" asks for the period (today, yesterday, 7 days, 30 days, own dates).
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
- Q16. Hardening item. Fixed on dev (PR #264). Details are kept privately.
- Part of P8 (details are kept privately).

**Open: found during the fix, the owner decides**
- Q17. Hardening item. Open (the owner decides). Details are kept privately.
- Q18. Hardening item. Open (the owner decides). Details are kept privately.
- Q19. Hardening item. Open (the owner decides). Details are kept privately.

**Open: listed, not fixed**
- Q20. Hardening item (rest of P8). Open. Details are kept privately.
- Q21. Hardening item. Open. Details are kept privately.
- Q22. The dashboard's Room Status date box starts on the device's own date, not India's (a device
  set to another time zone, around midnight).
- Q23. Cleaning page: five small texts (worker number, worker and photo counts, "Present" and
  "Rostered" marks, 0.62-0.68rem) are left as they are. Raising them moved the page's height by a
  few pixels, and the "waiting note never covers Submit" check (U6) depends on that height while
  the worker list is still loading. To be done with U7 (the Submit bar that does not stay at the
  bottom), where the note's place is decided.

**Notes from the review (no change needed)**
- The message in Q10 covered only the top bar (menu, bell, profile), not the whole screen.
- Long reports: no change needed (details are kept privately). The other
  export buttons already send the page's own dates.
- A note on the history of Q4 is kept privately.
- A second note on Q4 is kept privately.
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
  - **Fixed 2026-12-30 on dev (branch fix/supervisor-not-pre-ticked), proven first by clean-page-supervisor-not-ticked.test.js:** the present list says which record is a supervisor's own; the cleaning form lists it with a "Supervisor" badge and does not tick it. A supervisor who did clean can tick herself.
- **W4 The roster page's own scanner starts a roster on a scanned room, not on its floor.** The cleaning screen reads the floor's rosters, so those workers would not show as "Present" there. Where: supervisor-attendance.html resolveQrAndStart.
- **W5 The grey "Rostered" badge on the cleaning form asks by cleaning round, while rosters are kept under GENERAL.** With a round chosen the badge would not show. Where: supervisor-clean.html loadWorkers; duty-roster.js floor-workers.
- **W6 A clock-in with no clock-out leaves the day without hours, and nothing lists who is still clocked in.** A later recalculation of that day stores the work shift's end as the clock-out, with no mark that it was assumed. Where: attendance-calc.js (virtual OUT).
  - **Fixed 2026-12-30 on dev (PR #277).** A day nobody clocked out is counted to the end of its work shift and marked "finish assumed" when the worker is next clocked in; the admin's daily table reads "At work", "Not recorded" or "(assumed)"; the supervisor's list names yesterday's missing clock-outs and takes the real times.
- **W7 A worker marked Present with a written reason in place of a photo gets no clock-in** (the photo upload makes it); the supervisor's own mark does. Where: attendance.js photo route; supervisor-attendance.html.
  - **Fixed 2026-12-30 on dev (PR #276).** The Save clocks in every worker newly marked Present, at the start time the supervisor states or at the moment of saving.
- **W8 Grace minutes do not reach the stored late figures:** "late" counts any minute after the work shift's start. Where: attendance-calc.js (isLate is not saved); employee-days.js.
  - **Fixed 2026-12-30 on dev (PR #270).** Late minutes are 0 within the grace time and the full minutes after it; a start within grace is not short either (PR #274).
- **W9 At clock-out a person's hours are judged against their assigned work shift or the hospital's default, not the work shift saved on that day's attendance** (a supervisor picks one on the Scan screen; the linked staff record has none). Where: time-punch.js; attendance-calc.js.
  - **Fixed 2026-12-30 on dev (PR #270).** The work shift saved on the day's attendance decides, and stays.
- **W10** Hardening item. Open. Details are kept privately.
- **W11 Three routes for corrections have no screen:** wrong worker (correct-worker), a worker's work shift for the day (worker-shift) and PATCH attendance. A supervisor's Save records no old values in the history.
  - **Partly done 2026-12-30 on dev (PR #275):** a supervisor's change of a saved mark asks a reason and the history keeps the old value; the single-mark route follows the same rule as the Save. The two other routes still have no screen.
- **W12 A late cleaning shows "Late" in Cleaning Records but not on the dashboard's photo cards or in Room History; a flag sends the supervisor no notice.**
- **W13 The AI assistant is given cleaning rounds as "shifts" with no explanation, and no work shifts, clock times or floor check-ins,** so staffing advice can read a round as a staff shift. Where: ai.js prompts.
- **W14 Columns named "Round" / "Cleaning Round" on the attendance and employee screens show the attendance bucket** (usually GENERAL), not a cleaning round. Where: employee-days.js cleaningShift; admin-attendance.html; admin-employee.html. The cleaning CSV's "Shift" column is the round (renaming a CSV column may break a hospital's own sheet: owner).

Owner decisions (recommendations are in the private guide and the 30 Dec answer):
- **W15 Overtime is every minute worked beyond the work shift's expected minutes, with no approval and no lower limit;** coming early counts. In advanced mode, breaks nobody pressed count as work. No pay amounts exist: days, hours and overtime minutes only.
  - **Decided and built 2026-12-30 on dev (PR #274):** overtime is the time after the work shift's end beyond a full day, from the hospital's minimum (setting "Overtime counts after", 1 hour unless changed); coming early is not overtime. Advanced mode's unpressed breaks are unchanged.
- **W16 A clock-out re-judges the day's status from the hours** (75 % Present, 40 % Half day, else Absent) unless an admin set it. A wrong or early clock-out can turn a supervisor's Present into Half day.
  - **Decided and built 2026-12-30 on dev (PR #271):** a clock-out no longer changes the mark; the supervisor is asked "Present or Half day" when the hours are short.
- **W17 "Allow Duplicate Cleaning" is changed outside the Settings page;** round times can be edited in three places; "Floor check-in before cleaning" and "A room's QR also counts" could be one choice (Off / Floor poster / Any room on the floor); the Settings page does not show the attendance mode that switches four settings off.
- **W18 With "Auto-deduct breaks" off (semi mode), the break was still taken off the hours target.** A plain 9–5 day with a 30-minute lunch showed 8 h worked against 7 h 30: 30 minutes of overtime, and a late start of 30 minutes showed no shortfall. Proven by test (attendance-calc.test.js, 4 failed). Fix built and held as draft PR #267, because it changes hour figures: owner confirms. Advanced mode keeps the old target (its paid-break rule is undecided).
  - **Built 2026-12-30 on dev (PR #273, replaces #267):** the work shift form asks "breaks are part of the paid day / unpaid"; the target keeps the break when it is part of the paid day (semi mode).
- **W19 Editing a work shift's times or breaks does not refigure past days, but any later recalculation of an old day (a punch or admin edit on it) uses the shift as it is now.** The day keeps no copy of the rule it was judged by. Proposal: a used work shift's times and break rule are not edited in place; a change makes a new version from a date (owner).
  - **Fixed 2026-12-30 on dev (PR #270), another way than proposed:** each day keeps a copy of the rule it was first judged by (work shift times, grace, breaks, overtime minimum), so editing a work shift or the overtime setting never re-judges old days. No shift versions were needed.
- Already listed and still waiting: S2, A9 (a supervisor's Save re-saves every worker), A10 (the no-photo reason is asked again; fix held on a branch), G5 (ask for a work shift on the checklist in every attendance mode), N6 (which date a night belongs to), P1, Q19, R7.

## X. Attendance plan, built 30 Dec 2026 (owner-approved, one run on dev)

Built as PRs #269-#278 and the screens PR; each has its tests and impact list. Besides the entries marked above (A1, A3, A4, W6-W9, W11, W15, W16, W18, W19):
- **X1 Saving from a page opened earlier could replace a mark someone else had made since.** Fixed (PR #275): each mark says what the page showed; the newer mark is kept and named to the supervisor. Marks set by the admin are not changed by supervisors.
- **X2 The four reports each had their own copy of the payable-days formula.** One shared counting now (PR #278), by the hospital's choice of the setting "Weekly offs and holidays are counted": As before / Fixed weekly off days / Flexible offs. A change starts with the month it is made in; earlier months never change.
- **X3 Old counting, kept under "As before" and not changed:** Present on a half-day holiday counts 1.5 days; Leave or Present on a weekly off or a full holiday is counted on top of that day's credit; offs and holidays are credited for days before a person joined (A4). The new counting pays a day once and only for the days employed.
- **X4 Holiday changes left no history row.** Fixed (screens PR): adding, bulk adding and removing are kept, and the page warns when the date has passed.
- **X5 Holiday "same date every year" (isRecurring) is stored and never used; "Optional" holidays are listed and never counted.** Open, owner: keep, use or remove. A closed-and-unpaid day cannot be recorded yet.
- **X6 In semi mode the Break buttons never changed the hours** (only the planned break was cut). They are hidden when the hospital's breaks are part of the paid day (PR #273). Open: they still show for unpaid breaks, where they also change nothing.
- **X7 In advanced mode the work shift's break choice has no effect** (breaks are measured from the buttons; unpressed breaks count as work, W15). The form says so. Open until a hospital in that mode asks.
- **X8 The worker's own QR mark (advanced mode) does not write the first clock-in to the day or close earlier open days.** Open (the Save and Punch IN do).
- **X9 ✔ (30 Dec: the test now waits for the row) A test can fail by timing: full-report-period.int.test.js "an export is recorded for the caller's hospital only"** counts a history row written after the answer. Failed once in CI on 30 Dec, passed on re-run. Open: wait for the row in the test.
- **X10 "Regular Leave" and "Paid Leave" both count as a payable day.** Owner is asking the hospital; unchanged. In flexible months Leave is paid only beyond the month's offs, so a day is not paid twice meanwhile.
- **X11 A holiday that falls on an off weekday** is one paid day in every counting (in flexible months it is the holiday, not also an off). Owner to confirm with the hospital whether flexible staff should get both.
- **X12 Independent review of this build (five reviewers, each finding checked by a second one): 18 findings confirmed, none about the separation between hospitals.** All fixed with a test that failed first (PRs #281, #282): a clock-in left behind when a mark was corrected, the team clock-out stopped by one worker on Leave, entered finish times not asking about short hours, a night-shift start after midnight, the supervisor's own mark, leave rows and the admin's mark, the round-fallback rule copy; and in the counting: offs judged on whole months in every day-by-day view, Leave on a half-day holiday, days worked before the joining date, the order of "not marked" absences, two old-counting edge cases of the individual report, and the monthly PDF in a flexible month.
- **X13 Not built in this run, still open:** refused cleaning attempts are not stored; "rooms due on her floors and not done" per supervisor; extra cleaning with a reason (owner undecided on repeat cleaning); one three-way floor check-in choice; the "Round" columns that show the attendance list (W14); a paid/unpaid flag for holidays; a filter for "finish assumed" on the admin's daily page (the monthly export has the count, the daily table the label).

## Y. Weekly offs, built 30 Dec 2026 (owner request; PRs #283-#286)

- **Y1 Changing a hospital's weekly off days changed every earlier month's report.** Fixed (PR #283): the days keep the month each choice started in, as the off counting does. Test: Sunday to Friday left September as it was (before the fix: four absences for a person who had none).
- **Y2 Only the platform owner could choose weekly off days, and only in Semi or Advanced mode** (the boxes were hidden in Basic mode, yet sent with every save of the hospital form). Now the hospital's own admins set them on Settings > Weekly offs (PR #285); the owner's form no longer holds them.
- **Y3 One weekly off for the whole hospital: staff with a different day, or rotating beside fixed, could not be counted.** A person can have their own rule (PR #284 counting, PR #285 screen); every screen and export counts the person by it.
- **Y4 A supervisor's quick Save could mark a person on their off as Present** (every unsaved name starts as Present). In hospitals with fixed off days or offs on any day, a person who is off today is no longer ticked; offs can be noted in advance (PR #286). Hospitals counting "as before" see no change, so the live hospital keeps this risk until its admin chooses "offs on any day".
- **Y5 ✔ (PR #289) a person with no joining date is counted from the 1st of the month.** A worker added on the 20th without a date shows absences (or used-up offs) for the 1st to the 19th. The worker form does not ask for the date. Owner to decide: make the date required for new people, or count from the day the record was made.
- **Y6 ✔ (PR #290) on a holiday the supervisor's list still ticks everyone Present.** A quick Save on Diwali marks the whole list as "holiday worked". Same risk as Y4; not changed in this run.
- **Y7 NOT A BUG (checked 30 Dec: the audit screen shows "Setting Changed"). Was: "Setting changed" has no readable name on the audit log screen** (the row shows the code `setting_changed`). The weekly-offs page has its own history.
- **Y8 Not built, owner to decide:** a hospital with no paid weekly off at all (today at least one day must be chosen; none has always been counted as Sunday); a "compensatory off" for a person on a fixed day who works it and takes another day (today: one off day worked and one absence, the same total pay); a limit or alert for too many people off on one day (the supervisor is told who else is off when she notes one; nothing stops her); offs noted while the phone has no network (she is told to note it later; the count is right either way).
- **Y10 Independent review of this build (eight reviewers, each finding checked by a second one; the first run was cut short by a usage limit and finished on a second run): 24 different findings, none about the separation between hospitals.** Fixed with tests that failed first (PR #287): a hospital form or the old Settings page disturbing a change that waits for next month; the Settings page telling next month's counting as today's; a save landing in another month than its check showed; in a hospital counting "as before" a person's own rule put only that person on the new counting (own rules now rest there and are refused until the hospital's rule changes); "As before" could not be chosen again after leaving it; the individual report's heading used the hospital's off days for a person with their own; the supervisor's unsaved tick lost after a note for another day; a photo for a person who is off; the list read twice on every refresh; a person marked as working still shown as off; notes of past days could be taken back; the hospital data reset left the notes; people left ticked on the weekly-offs form; the password field hidden after the pass ran out; the check counting a holiday as an off. Stated, not changed: when notes exist, "of which not marked" follows the day that reads Absent (the absences, offs, paid leave and payable days never move).
- **Y9 Kept as it is:** attendance mode, modules, NABH and the two hours thresholds stay on the owner's hospital form (BUGS.md W and S: the mode decides what evidence phones collect).

## Z. Open points finished before the production decision, 30-31 Dec 2026 (owner's twelve points)

Each is a PR into dev with its tests and impact list.
- **Z1 Joining date (Y5).** New people join today unless a date is given; the Workers page counts the people with no date and one step gives each the day its record was made (PR #289). Existing people are never changed silently.
- **Z2 Holiday (Y6).** On a full holiday nobody is ticked on the supervisor's list, in every hospital; "All Present" still works after saying what it means (PR #290).
- **Z3 Paid-day rules as settings, each starting as today's counting (PR #291):** a holiday on a day that counts for offs (one paid day, or the holiday and the off is still given); offs not taken by the month's end (paid, or lapse); weekly offs are paid days (on, or off for staff paid only for days worked). Regular Leave stays a paid day; the monthly report says in words what payable days include. OPEN, hospital to answer: whether Regular Leave is paid (a setting needs the leave kind per day in four exports; not built).
- **Z4 Swapped off (PR #292).** A noted day off of a person with fixed off days stands for an off day worked in the same month and reads Off; same pay.
- **Z5 Many people off on one day (PR #293).** The admin sees the offs noted for the coming two weeks, day by day. No limit is enforced (recorded in IMPROVEMENTS if a hospital asks).
- **Z6 Supervisor's day (X13, PR #294).** Refused cleaning records are kept; rounds due on her floors and not done are listed per day.
- **Z7 Extra cleaning (X13, PR #295).** A room cleaned again in the same round is recorded with a reason and never counts as a round done.
- **Z8 NOT DONE on purpose: one three-way floor check-in choice (W17).** It only changes how two switches are shown; the live hospital has floor check-in off. Left for after the release.
- **Z9 Small fixes from re-reading these lists:** the holiday preset (A17), the Terms page said photos are deleted after 7 days while the Privacy page and the product keep them at least a year (M37), hardening item M63 closed (the route is now in the hospital-wall test), the timing test (X9), and proof of health after use (the health answer counts requests and server errors; the dev check fails on any: PR #288).
- **Z10 LEFT AS IS, with the reason:** a night-round draft is dropped just after midnight (P4): the same-day rule is what stops last night's photos from landing in this morning's round; production keeps no draft at all. Owner decisions, none worse than production: hardening items Q17, M6 and G6 (details in the owner's private guide), supervisors counted in NABH "active workers" (R7), marks after midnight for night staff (N6), an admin edit that removes clock times it cannot show (A28b), a record that waited more than a day on a phone filed under the arrival day (M10).
- **Z11 Attendance mode "Advanced":** items S2, X8, Q19 and P1 concern only this mode (details in the owner's private guide). No hospital should be moved to Advanced before they are closed; whether the live hospital uses it is a fact still needed from production.
- **Z12 Independent review of Z1-Z9 (12 reviewers, 30 Dec): about 20 separate findings, none about the separation between hospitals. Fixed, each with a test:** with weekly offs unpaid, a holiday on a fixed off day and Leave days are still paid; an extra cleaning needs a reason the supervisor chose (none is pre-chosen) and is never "late"; a night round cleaned after midnight is not listed as "not done"; a refused record that arrived after midnight is still shown on the day she pressed; a "no photo" reason given for a person who is off today ticks them Present; a note for the 1st of a month counted "as before" is not shown as "off tomorrow"; the monthly PDF's "Calendar Days" in an any-day month; the swapped-off label on the employee page; the joining-date step fills only the active people it counted, and an empty date on a supervisor's form no longer erases the staff record's date (PR #289); a "busy, try again" answer is not a server error in the dev check (PR #288). **Recorded, not changed:** an old cached admin page shows a swapped off as "Off" without the words "in place of"; "due, not done" judges past days by today's round hours and does not use the hour she checked in on the floor; W14 (the "Round" column name).
- **Z13 Production compared with dev along the daily work, 31 Dec (nine reviewers, then checked in code).** Fixed, each with a test: the bulk joining-date step could change absences of finished months (removed; the list names only people added this month); one cleaning record that can never be sent held back every newer room on that phone; phone storage that never answers left the cleaning form without its worker list; the warning "a photo failed to upload" was no longer shown; two different nursing reports sent from one open form without network were taken for one (same for a complaint changed after a failed try); a clock-in on a day nobody marked could become a paid day at the next clock-in, also in a finished month.
- **Z14 Recorded from Z13, not needed before production:** a cleaning record that waits on a phone for more than 24 hours is stored under the day it arrives and can take that day's round (M10, owner decision of 2026-12-07); reasons and start times typed in the attendance Save are asked again after a failed Save; the start-time sheet is pre-filled from the page's work shift, not each worker's own (Semi/Advanced); My Tickets loads 100 rows, open first, so with 100 or more open tickets a supervisor's own In Progress tickets can fall off the page; "Too many requests" at sign-in does not say to wait 15 minutes; Print QR shows floor check-in cards also where the setting is off; two extra closing braces in design-system.css switch off the wide-screen rule; emptying a supervisor's joining date does not empty the staff record's.
- **Z15 A hospital that already worked in attendance mode "Advanced" (31 Dec, a copy of that way of working; 14 reviewers in two rounds).** Fixed, each with a test: months of photo clock-ins read as "never left" by the new clock-time features (setting `attendance.clockTimes`, off for existing hospitals); a second row for one person and day; photos put on a mark that was not saved, or on an Absent one; her own selfie not asked for again after a failed upload; a slow camera hidden after 7 seconds; a night's second pass refused, or blocking the first one that waited on a phone; a refused record opened again the next day saved as today's round; the team not offered on the next floor; night rounds in the period report, room board, dashboard, PDF, assistant and employee page; a floor-QR mark of an earlier day (now said on the page, not sent under the wrong day). Tests: live-hospital-advanced, night-in-period-report, night-round-next-night (database), supervisor-photo-goes-where-it-belongs, live-hospital.spec.js (browser).
- **Z16 Recorded from Z15, not needed before production:** the heatmap, the room history and the NABH report still file a night cleaning after midnight under the new day (as production); an admin's Reset leaves the day's background clock-ins; with "Allow Duplicate Cleaning" on, a second cleaning is saved without a reason (the Extra box needs it off); the Night round can be chosen all day on the cleaning form when the room has it scheduled; a refused offline floor-QR mark is only written to the log, not said on the page.
- **Z17 The way back** no longer needs a revert on main (main's tests lack the browser job its protection asks for): the workflow "Go back to the version before" starts the kept image in about half a minute. Tested with real containers in CI.
- **Z18 The live hospital's real facts (31 Dec, its own screens).** No Night round, four work shifts, repeat cleanings, some clock-outs, supervisors who never work. The demo hospital and the upgrade rehearsal now follow them; release notes section 10. The rehearsal also compares every person's paid days in the last three complete months.
- **Z19 NABH report said more than the app knows.** Fixed: how to read each figure (screen and PDF), records split into rounds done / repeats / outside the schedule, never-cleaned places named, attendance on finished days and without people never marked. The score is counted as before. Test: nabh-honest-report.int.test.js.
- **Z20 Smaller points from the same check, fixed:** a changed cleaning schedule left no trace (schedule-change-kept.int.test.js); "How often" could contradict the ticked rounds (schedule-form.spec.js); pale buttons on white pages; a saved assistant answer looked like a new one; photo lists loaded every photo at once; the audit log's filters read every row; the photo tab cut a day at 200.
- **Z22 NABH counted empty rooms as missed** (39% on the live hospital, where every room with a patient is cleaned). Owner decision 31 Dec 2026, in place of 23 Dec: the result is for rooms in use, from the day empty rooms are recorded; before that no percentage for patient rooms and nothing estimated. Open (small): in the first days of recording a place cleaned once a week counts one round for a part of a week; the Analytics and dashboard percentages still count empty rooms as missed until "Vacant rooms" is on. Test: nabh-honest-report.int.test.js.
- **Z23 NABH attendance counted people who come only at times as absent every day.** Fixed: an unmarked day is an absence only after marks on 3 of the 7 days before. Pay and attendance reports untouched. Test: same file.
- **Z25 A test failed for the whole of 1 January** (it expected no year on a date of the year before) and would have stopped every deployment that day. Fixed: the test. Found by the New Year rehearsal.
- **Z24 Five big reports at once: the page gave up after about 9 seconds ("Server is busy").** Fixed: it waits for its turn. Test: frontend-fetch.test.js.
- **Z21 Later, before 3 to 10 hospitals share one server:** more memory and database connections; the analytics "workers" answer without dates reads the whole history; NABH and Analytics photo counts group every hospital's photos; the Analytics report and the NABH preview up to 31 days skip the queue, attendance reports always use it (two at a time for all hospitals, so month ends will wait); the dashboard loads again at each return to the tab; no small previews (lists show the full 800 px photo). For production: a nightly dump and a copy outside the server.

## AA. Supervisor's screens and the work shift of the day, 31 Dec 2026 (owner's main rule: CLAUDE.md)

Built on dev:
- AA1 fixed: a floor with nobody on its list kept the people of the floor before on the screen under
  "0 workers"; a slow answer for the floor she had left could also be drawn on the new one.
- AA2 fixed: Tea and Lunch buttons showed for every work shift, also without breaks. They now follow the work
  shift the person works that day; a running break can always be ended.
- AA3 built: her floors of the day are buttons on Attendance, with "+ Floor" and "Scan QR"; "Add or remove" in words.
- AA4 built: Scan screen: a floor offers its workers' attendance first, a room "Room empty (no patient)".

The day's work shift decides everywhere (AA5 to AA9 fixed on dev):
- AA5 fixed: a work shift corrected after the clock-out was saved, but late, early and overtime stayed as judged
  by the wrong one. Saving now figures the day again.
- AA6 fixed: "When did they start work?", the early clock-out reason and yesterday's finish time used the work
  shift at the top of the page. They use each person's own of that day.
- AA7 built: "Work shift for everyone" on Attendance: one tap for all, then one person on their card. Left alone,
  each person's usual one is suggested.
- AA8 fixed: the monthly report, CSV and PDF for one work shift counted a person's days on another one as Absent.
  The filter now chooses people; all their days count.
- AA9 fixed: Employee page: a supervisor's "rounds due and not done" follow the day's work shift.

Start and finish times (owner 31 Dec 2026), built on dev:
- AA18 built: start and finish on each person's card with "Correct" (reason needed); the admin's daily list says
  who corrected them, when, why and what they were.
- AA19 fixed: "Clock out all" also sent home people whose own work shift was still running. They are now listed
  with the time they work until, not ticked; leaving early needs a reason.

Older points seen in the review of these screens (open):
- AA10 A supervisor's own running break shows as not started after the page is loaded again (the break status is
  read for the floor's list only).
- AA11 fixed: leaving a floor whose people are only ticked Present by default gave no warning. She is asked once
  per floor and day: "Stay and save" or "Leave without saving".
- AA12 fixed: one supervisor using two phones: "Save Workers" from an older list replaced the list changed on the
  other phone. Both phones' changes are now kept, and she is told.
- AA13 Changing the date while a list is loading can show the other date's list for a moment.

Paid days (weekly offs, owner's rule of 31 Dec 2026; hospitals counting "as before" are not touched):
- AA14 fixed: Leave days beyond the month's offs were always paid. Now the hospital's choice ("Leave days are paid").
- AA15 fixed: an off taken on a half-day holiday gave one and a half paid days. It is one.
- AA16 fixed: the monthly PDF and the employee page did not show the offs; no report showed the days not paid.
- AA17 fixed: offs not taken that lapse were called "incl. off days worked" under the paid days.

## Not reachable today

- **Leave module: no page calls it.** Its code counts Sundays and holidays as leave days, double-deducts overlapping leave, and can accrue twice a month. Fix it before adding a leave page.

## H. Hardening fixes, 25 Dec 2026 (master audit)

Found by the master audit of 24 Dec 2026 or while fixing it; each proven by a test that failed first.

- **H1 Two supervisors marking the same room empty at the same moment were both saved (two open vacancies), and the same offline mark sent twice at once could show as "not saved".** Fixed (PR #127): the mark is saved under a lock on hospital + room with a re-check (as C7); the losing copy of one clientRef gets the saved row. Test: vacancy-same-moment.int.test.js.
- **H2 A late "Patient is here now" ended a vacancy marked after it was pressed** (that vacancy ended at zero length and its rounds counted as missed). Fixed (PR #128): a vacancy that began more than 2 minutes after the tap is left running. Test: vacancy-late-occupied.int.test.js.
- **H3 Phone records were judged late by their photo upload time** (the arrival was taken after the whole upload was read). Fixed (PR #129): the arrival is stamped when the request starts, for cleaning records, check-ins and vacancy marks. Test: outbox-arrival-time.int.test.js.
- **H4 The same cleaning record sent twice at the same moment answered one copy 409 "already cleaned"**, so the phone showed a saved record as not saved. Fixed (PR #130): the clientRef is looked up again before answering 409. Test: cleaning-replay-in-flight.int.test.js.
- **H5 A saved floor check-in sent again could be refused** (check-in switched off meanwhile, or the scan-time check). Fixed (PR #131): the replay is answered first. Test: checkin-replay-first.int.test.js.
- **H6** Hardening item. Fixed on dev (PR #134). Details are kept privately.
- **H7** Hardening item. Fixed on dev (PR #137). Details are kept privately.
- **H8 "Delete hospital" asked one question that named no hospital, promised a purge that never happens, and could not be undone.** Fixed (PR #138): the page asks for the hospital's typed slug and says what really happens (switched off and hidden, nothing deleted); a deleted hospital can be restored. Test: superadmin-restore-hospital.int.test.js.
- **H9 A "Reset all data" run that failed part way left the hospital locked** (its users got 503, a new run was refused for 10 minutes); no test called the route. Fixed (PR #139): a failed run unlocks the hospital; the route's first test. Test: superadmin-reset-data.int.test.js. Waiting for the owner: keeping the audit log on reset (branch fix/reset-keeps-audit-log, no PR).
- **H10 Permanently deleting an inactive worker erased their attendance, time punches and leave rows** (database cascade). Fixed (PR #141): refused with 409 "stays archived" while such history exists, as for supervisors; cleaning records stay deletable-unlinked as before. Listed for the owner's confirmation. Test: worker-delete-keeps-history.int.test.js.

- **H11 The NABH report loaded a nested room and floor for every record it never read.** Fixed (PR #164): only the columns it reads; the answer is byte-identical (golden). Test: nabh-report-lighter.int.test.js.
- **H12** Hardening item. Fixed on dev (PR #165). Details are kept privately.
- **H13 Visitor pages showed a raw "Unexpected token" parser message when a proxy answered** (deploy gap, empty 502, Wi-Fi sign-in page). Fixed (PR #180): the complaint and nursing forms, the QR attendance mark and the review link read the answer only when it is JSON, otherwise the page's own plain message. Test: visitor-pages-plain-errors.test.js.
- **H14** Hardening item. Fixed on dev (PR #181). Details are kept privately.
- **H15** Hardening item. Fixed on dev (PR #182). Details are kept privately.

- **H16** Hardening item. Fixed on dev (PR #189). Details are kept privately.
- **H17 The audit log's date filter cut days at UTC** (entries from midnight to 05:30 India time showed under the previous day). Fixed (PR #194): India days on the server and on the page's quick buttons. Tests: audit-log-india-days.int.test.js, audit-log-quick-dates.test.js.
- **H18 The admin vacancy and floor check-in lists ran several queries per row and stopped at 500 rows without saying so.** Fixed (PR #195): a fixed number of queries, and truncated: true when the 500 limit cut the list (pages do not show it yet). Test: admin-lists-batched.int.test.js.
- **H19** Hardening item. Fixed on dev (PR #196). Details are kept privately.
- **H20** Hardening item. Fixed on dev (PRs #197, #208). Details are kept privately.
- **H21** Hardening item. Fixed on dev (PR #201). Details are kept privately.
- **H22 The dev deploy migrated the database without a fresh dump.** Fixed (PR #209): it dumps first and stops if the dump fails. Production needs the same lines at the release (owner OK). Test: infrastructure/test-deploy-script.sh case 10.
- **H23 Only one restore procedure was written.** Done (PR #210): docs/backup-and-restore.md has "restore everything" and "restore one hospital" (SQL checked against the schema in a rolled-back transaction).
- **H24** Hardening item. Done on dev (PR #211). Details are kept privately.
- **H25** Hardening item. Fixed on dev (PR #222). Details are kept privately.
- **H26** Hardening item. Fixed on dev (PR #225). Details are kept privately.
- **H27 A new hospital's admin had no list of what to set up.** Done (PR #226): a checklist on the admin home (rooms, schedules, posters when floor check-in is on, workers, supervisors, first cleaning), counts only, gone once all are done.
- **H28 Nothing tested setting up a hospital the way the owner does.** Done (PR #227): a browser journey from New Organization through 150 pasted rooms and 40 pasted workers to the first cleaning.
- **H29 In a dead zone only the oldest waiting room said "No network"; the next room saved showed "Sending to the office..." until the network returned.** Found by the 2 GB Android offline check. Fixed (PR #233): every record still waiting is told when sending stops. Test: e2e/tests/phone-outbox.spec.js "no network, two rooms".
- **H30 A hospital Wi-Fi sign-in page answering 200 made the phone drop a waiting room as "Sent to the office".** Fixed (PR #238): a record counts as sent only when the app's own answer names it. Test: e2e/tests/outbox-robust.spec.js.
- **H31 When phone storage failed, the cleaning screen said "queued and will retry automatically" but kept the record only in memory.** Fixed (PR #238): it sends once with one record id kept for the form and says "NOT saved" if that fails; pressing Submit again never makes a second record. Test: outbox-robust.spec.js.
- **H32 Expired cleaning drafts (and their photos) were hidden but never deleted** (they piled up on 2 GB phones). Fixed (PR #238): deleted when a cleaning screen opens. Test: outbox-robust.spec.js.
- **H33 A room saved while another was still uploading waited until the next page opened** ("Sending to the office..." meanwhile). Fixed (PR #238); also found by the release review. Test: outbox-robust.spec.js.
- **H34 A guest complaint or nursing report sent twice (bad network, two taps) made two tickets; a nursing report saved offline was dropped if Chrome closed while sending.** Fixed (PR #237): the phone sends a record id and the server saves it once (new Ticket.clientRef, add-only); the report stays on the phone until its own answer. Tests: complaint-client-ref.int.test.js, nursing-queue-keep-until-sent.test.js, scan-client-ref.test.js.
- **H35** Hardening item. Fixed on dev (PRs #237, #241); owner questions open. Details are kept privately.
- **H36 A stored value the encryption key cannot read was shown as empty with no trace.** Fixed (PR #235): a fixed placeholder and one log line per process. Open: while the key is wrong, saving any other change to that worker is refused, and emptying the box replaces the stored value.
- **H37** Hardening item. Fixed on dev (PR #236). Details are kept privately.
- **H38 A night supervisor could not check in on a new floor after midnight** (floor check-in on): the page asked for attendance on the new date only. Fixed (PR #240): yesterday's row counts while its night work shift is still running; only where floor check-in is on. Which date a night belongs to stays N6. Test: floor-check-in-night-gate-page.test.js.
- **H39** Hardening item. Fixed on dev (PR #240). Details are kept privately.
- **H40** Hardening item. Open; some parts fixed (see H42). Details are kept privately.
- **H41 More found in reviews, open:** "Room empty" / "Patient is here now" sends used when phone storage fails count any 2xx as saved and carry no record id; when two copies of a guest complaint race, the losing copy's photos stay in the bucket unused; a nurse who changes the room after a failed send gets "Invalid clientRef" until the form is reopened.
- **H42** Hardening item. Fixed on dev 28 Dec (PRs #243, #246, #247, #248); one part partly. Details are kept privately.
- **H43 The room history listed the workers of one cleaning in database order** (a saved answer failed once in CI). Fixed (PR #245): name order. Test: equal-entries-order.int.test.js.

## K. Code hygiene (nothing visible to users today)

- **K1 The sign-in check swallowed a failed "last seen" update.** Fixed (PR #219): logged, redacted. Test: test/last-seen-failure-logged.test.js.
- **K2 chainsFor is copied in room-vacancies.js and floor-check-ins.js** (its home would be services/floor-check-in.js).
- **K3 Test hygiene: every app start rewrites QR codes containing - or _ across the whole database** (locations.js migrateSpecialCharQrCodes). On a shared test database this changes other tests' codes; tests should use A-Z and 0-9 codes. Production codes are generated in that form, so nothing changes there. Seen on CI 30 Dec 2026: list-counts-per-hospital compared two answers while another test file started its app in between; passed when run again.
- **K4** Hardening item. Fixed on dev 2026-12-25 (PR #231). Details are kept privately.
- **K5 Test hygiene: first-login-password-change.int.test.js picks "an admin of hospital A" without an order,** so it sometimes picks the admin the test before it made (who must still change the password) and fails. Failed once on CI 30 Dec 2026, passed when run again. Fixed 31 Dec: the test takes the seeded (first) admin. Nothing in the app.

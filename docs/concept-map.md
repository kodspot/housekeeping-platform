# Concept map — where each idea lives

Start every impact list here (CLAUDE.md rule 3). When a request names one concept, change
**only that concept**, but check **every** place listed for it, and run the tests listed for it.
Generated from the code on 2026-12-06 (`grep`); when you add a place, add it here too.

## 1. Cleaning ROUND (UI: "Round"; code: `Shift` enum + `ShiftConfig` + `CleaningSchedule.shifts`)
What it is: the time windows in which rooms must be cleaned (Morning, Afternoon, Evening, Night),
and which rounds each room needs.
- Server: services/round-times.js (default round times + the hospital's saved times; use it, do
  not copy the defaults), routes/cleaning.js (submit, late, duplicate checks, GET /shift-config; a submit is judged at the
  moment Submit was pressed: arrival minus the phone's sentAt - submittedAt, up to 24 h; clientRef = saved once),
  routes/attendance.js (PUT /shift-config), routes/locations.js (room schedules),
  routes/analytics.js, routes/nabh.js, routes/reports.js, routes/ai.js, services/attendance-calc.js
  (legacy break fields only when no WorkShift).
- Screens: admin-dashboard, admin-cleaning, admin-attendance (round editor), admin-locations,
  supervisor-clean, supervisor-attendance.
- Phone outbox: js/outbox.js (cleaning submits saved on the phone, sent from every supervisor page).
- Tests: golden screens (dashboard, overdue, room-status, heatmap, analytics-report, nabh-preview),
  phone journey (cleaning steps), wall tests.

## 2. Employee WORK SHIFT (UI: "Work Shifts"; code: `WorkShift`, `Worker.workShiftId`)
What it is: a person's working hours, breaks and grace time; decides late, overtime and hours.
The one selected for the day (`Attendance.workShiftId`, judged by its copy `shiftRule`) decides that day; the
person's usual one (`Worker.workShiftId`), then the hospital's default, is only the suggestion (dayRule in
services/attendance-calc.js). Break buttons follow the same (getBreakTypes in supervisor-attendance).
On Attendance (supervisor-attendance) "Work shift for everyone" selects it for the day in one tap (kept on the phone for
that day), each card changes one person; times asked there come from each person's own (dayShiftIdOf).
Reports filtered by a work shift choose PEOPLE (usual, or worked it in the period) and count all their days.
- Server: routes/work-shifts.js, routes/workers.js, routes/attendance.js, routes/time-punch.js,
  routes/employee360.js, routes/public.js (worker QR), services/attendance-calc.js,
  services/attendance-calendar.js, services/employee-days.js.
- Screens: admin-work-shifts, admin-workers, admin-attendance, admin-employee, supervisor-attendance,
  supervisor-scan, attendance (worker QR), superadmin-dashboard, js/app.js.
- Tests: golden screens (attendance-day/today/report/csv, employee360), phone journey (clock-in,
  breaks, clock-out), wall tests (S4 known hole).

- CLOCK TIMES are asked, kept and shown only where the hospital setting `attendance.clockTimes` is on
  (keepsClockTimes in services/settings.js; `org.clockTimes` in /auth/me, App.getClockTimes in pages; off for
  hospitals from before 31 Dec 2026). In Semi and Advanced an attendance photo always leaves a clock-in
  (TimePunch IN); without the setting `Attendance.firstIn` stays empty and nothing reads it.
  On the supervisor's card: start and finish, "Correct" (PUT /attendance/:id/times, services/clock-corrections.js:
  the punch itself is changed, the day figured again, the audit log keeps old, new, who, when and why; the admin's
  daily list shows it) and "Clock out all" (people whose own work shift still runs are not ticked).
  Tests: live-hospital-advanced.int.test.js, correct-times.int.test.js, e2e live-hospital.spec.js, card-times.spec.js.

## 3. Attendance BUCKET (code: `Attendance.shift`, `DutyRoster.shift`, `TimePunch.shift`; usually GENERAL)
What it is: part of the unique key of attendance, roster and punch rows. Not a real shift.
- Server: routes/attendance.js, routes/duty-roster.js, routes/time-punch.js, routes/analytics.js,
  routes/employee360.js, routes/public.js, routes/supervisors.js, routes/superadmin.js,
  routes/leave.js, services/attendance-calc.js, services/attendance-calendar.js,
  services/employee-days.js.
- Tests: golden attendance screens, phone journey, wall tests.

## 4. SUPERVISOR'S OWN attendance, punches and breaks (a `User` + its linked `Worker`)
What it is: the supervisor marks themself (selfie on the scan screen) and has their own clock-in,
breaks and clock-out, besides marking their workers.
- Server: routes/supervisors.js (creates the linked worker), routes/attendance.js (my-worker),
  routes/analytics.js, routes/employee360.js, routes/superadmin.js, services/employee-days.js.
- Screens: supervisor-scan (selfie), supervisor-attendance, admin-employee.
- Tests: phone journey (selfie, clock-in/out), golden employee360.
- Trap: the linked worker has type SUPERVISOR; some counts include it as a worker (bug R7, owner to decide).

## 5. COMPLETION % (rounds required vs rounds done)
What it is: the cleaning score shown to hospitals and auditors. Computed separately in several places
today (IMPROVEMENTS B5); they can disagree.
- Server: routes/analytics.js (dashboard, overdue, room status, heatmap, report), routes/nabh.js,
  routes/reports.js (PDF), routes/ai.js.
- Screens: admin-dashboard, admin-analytics, admin-nabh.
- Tests: golden screens (all analytics and NABH answers).
- Any change here (including the planned vacant-room status) must reach every place above, ideally
  after B5 puts the calculation in one shared module.

**Rounds not started yet (bug R2, owner's rule 2026-12-24):** today's figures count only rounds that
have started; missed = ended without a cleaning; running = not done yet. `roundState(times, shift, date,
now)` in services/round-times.js is the one check (dashboard `upcoming`, analytics report, heatmap, room
history, NABH, reports.js, ai.js). Test: test/integration/rounds-not-started.int.test.js.

**Weekly rooms on day-by-day screens (bug R4, fixed 2026-12-24):** `weeklyRounds(orgId, from, to)` in
services/weekly-rounds.js: a WEEKLY room is due on a day only when its round was not cleaned in the six
days before. Used beside `vacantRounds` at the same places (dashboard, overdue, problem-locations,
room-status, heatmap, room history, reports.js round progress, ai.js). Status `NOT_DUE` on the room board,
heatmap and history. Analytics report and NABH count one round per seven days and do not use it.
Test: test/integration/weekly-rooms.int.test.js.

## 6. VACANT ROOM (code: `RoomVacancy`; owner rules 2026-12-23; built in steps V1–V4)
A patient room (type ROOM, ICU or WARD, with a daily schedule; not WEEKLY) with nobody in it.
- Rules: marked empty by a supervisor with one photo; stays vacant until "Patient is here now"
  (no photo) or an admin ends it. A round is not required only if the room was vacant when the
  round STARTED. A cleaning record always counts as cleaned, once; cleaning is allowed in a
  vacant room. Completion = cleaned ÷ (required − vacant), always shown with the counts.
  A vacancy never expires. An admin can reject one (the sums then ignore it) and undo that.
  Rows are never edited or deleted.
- Setting `cleaning.vacantRooms` (off for hospitals from before, on for new ones) only gates
  NEW marks; stored vacancies always count, so switching it off never rewrites past reports.
- Code: services/room-vacancy.js, routes/room-vacancies.js (supervisor: GET /room-vacancies/room,
  POST /room-vacancies (multipart `image`), POST /room-vacancies/occupied; admin: GET
  /room-vacancies, POST /room-vacancies/:id/end|reject|unreject). Press time = now − agoMs
  (≤ 24 h), as cleaning records. Same floor check-in rule as cleaning. Super admin reset
  deletes the rows.
- Tests: test/integration/room-vacancies.int.test.js, both hospital-wall tests, audit-labels.
- Sums (V3): `vacantRounds(orgId, from, to)` in services/room-vacancy.js answers "vacant at this
  round's start?" for every screen: analytics dashboard, overdue, problem-locations, room-status,
  report (shiftCompletion + locationBreakdown), room-heatmap, room history; nabh.js (the
  report's result is for rooms in use, counted on the days given by `recordedDays()`; without such a day
  patient rooms get no percentage; owner 2026-12-31, in place of 2026-12-23; complianceRate unchanged); reports.js gatherReportData;
  ai.js fetchDashboardData / fetchOverdueData / fetchRoomStatusData / sqlRoomInfo. `required`
  in those answers is after the deduction. Vacancy fields (`vacant`, `vacantRounds`,
  `vacantShifts`, status `VACANT`) appear only for hospitals that have a vacancy in the period,
  so the saved screen answers (test/golden) are unchanged. A round not started yet is judged as
  of now. Night rounds are judged at the start of the India day (shortcut; bugs N1–N5).
  Tests: test/vacant-rounds.test.js (the rule), test/integration/vacant-completion.int.test.js
  (the owner's worked example on every screen).
- Admin (V4): admin-vacant-rooms page (linked from Settings › Cleaning and from the dashboard's
  completion tile): vacant now (longest first, photo, "cleaned since vacated"), history by date,
  end / reject / undo with a reason, CSV made in the page. Dashboard: counts under the
  completion %, `vacantRoomsNow`, vacant colour on the room board and room history (with the
  room's vacant periods, `vacancies`). Analytics: vacant per round and per room. NABH screen and
  PDF: the result itself (see Sums). PDF report: one line.
  Tests: e2e vacant-rooms.spec.js (phone), vacant-rooms-admin.spec.js (phone → admin → reject).
- Not built: weekly rooms, bed-level vacancy, enforced discharge cleaning, reminders.
- Started-rounds reporting (bugs R2, R4, R5, R6) is separate work needing the owner's approval.

## 7. HOSPITAL SETTINGS (per hospital; owner decision 2026-12-07)
What it is: switches a hospital sets to fit how it works. Every setting is listed once with its
default in services/settings.js; a hospital's own choice is an `OrgSetting` row; no row = default.
Only hospital admins and the super admin change them (never supervisors), with the password
asked again (15 min) and each change kept in AuditLog (`setting_changed`) for history/restore.
- Server: services/settings.js (list, getSettings, changeSetting), routes/settings.js,
  routes/superadmin.js (new hospitals get `newHospitalDefault` values).
- Screens: admin-settings (menu: Settings, js/app.js NAV_ITEMS).
- Tests: test/integration/settings.int.test.js (rules, hospital wall), e2e settings-page.spec.js.
- New features add their switches here and read getSettings(orgId); older settings still live on
  `Organization` (attendanceMode, allowDuplicateCleaning, ...), not moved. Weekly offs: §10.
- Hospital details (owner 2026-12-28): the same page lets admins change the hospital's logo
  (POST /locations/org-logo) and contact phone, e-mail, address (PATCH /settings/hospital-details),
  same password pass, audit `hospital_details_changed` / `organization_logo_updated`. These stay
  `Organization` columns. Name, slug, type, modules, attendance rules: super admin only.

## 8. FLOOR ROSTER (code: `DutyRoster` + `DutyRosterWorker`)
What it is: the workers a supervisor added to one floor for one day. One roster per supervisor,
floor and day: switching floors opens or starts that floor's roster, never moves one (bug A23);
a new floor's empty list offers the team she was with, ticked (31 Dec 2026).
A worker is marked once a day and counts as present on every floor a supervisor added them to,
and on the floor where they were marked (owner rule 2026-12-07).
- Server: routes/duty-roster.js, routes/attendance.js (present-workers, GET /attendance?rosterId,
  /attendance/floors, report floor filter, worker-shift, correct-worker), routes/analytics.js
  (floor coverage), routes/time-punch.js, routes/leave.js (supervisor's workers), routes/public.js
  (worker QR), routes/supervisors.js, routes/superadmin.js, services/attendance-calc.js.
- Screens: supervisor-attendance (open/start a floor), supervisor-clean ("✓ Present" and
  "Rostered" workers), admin-attendance (floors).
- Tests: e2e floor-rosters.spec.js, test/integration/present-workers.int.test.js, hospital wall.

## 9. FLOOR CHECK-IN (code: `FloorCheckIn`; owner decisions 2026-12-23; being built in 6 steps)
What it is: a supervisor's proof of being on a floor. Scanning the floor's poster (a FLOOR-type
location, `/a/<code>`) checks in on that floor and everything under it, until the end of their
work shift (today's own attendance shift, else the hospital default; night shift until morning;
after the shift, or none known: midnight) or midnight (setting). Rooms with no FLOOR above need
none. NOT a floor roster (§8): rosters are the workers list and feed analytics floor coverage.
Asked only when the setting `supervisor.floorCheckInRequired` is on and attendance mode is not off.
- Server: routes/floor-check-ins.js (GET mine, GET needed, POST), services/floor-check-in.js (end
  time, floor of a location, rules, checkInNeeded), routes/cleaning.js (refuses CHECK_IN_REQUIRED at
  press time; room QR counts = the submit checks in; pressed before the switch-on = never refused), services/settings.js (4 `supervisor.*` settings), routes/superadmin.js (reset).
- Screens: supervisor-scan (check-in box on a scanned floor), supervisor-clean (asks before photos), attendance.html (`/a/` poster in
  basic/semi), admin-qr-print (posters in every mode except off).
- Tests: test/floor-check-in-ends.test.js, test/integration/floor-check-ins.int.test.js,
  test/integration/cleaning-check-in.int.test.js, hospital
  wall (ids in request), e2e floor-posters.spec.js and floor-check-in.spec.js.
- e2e helper setupHospital switches check-in off unless { floorCheckIn: true }.
- Offline (step 4): a check-in pressed or scanned without network is an outbox item (kind
  'checkin', js/outbox.js), sent in scan order before later cleaning records, judged by how long
  the phone held it (scannedAgoMs). The cleaning screen does not ask while one is waiting.
- Admin (step 5): admin-floor-check-ins page (linked from Settings › Supervisors & floors):
  GET /api/floor-check-ins?date= (the day's check-ins) and POST /api/floor-check-ins/on-behalf
  (method ADMIN, required reason, audit action floor_check_in_by_admin).
- Selfie (step 6): setting supervisor.floorCheckInSelfie = EVERY_FLOOR: the Scan screen takes a
  selfie before checking in and sends it to POST /api/floor-check-ins/:id/photo (own check-in,
  once; audit floor_check_in_photo); shown on the admin list. An offline check-in keeps no
  selfie (shortcut, commented in supervisor-scan.html). FIRST_OF_DAY: the attendance selfie.

## 10. WEEKLY OFFS (owner 2026-12-30; hospital rule, a person's own rule, offs noted in advance)
What it is: which days a person does not work and is still paid. Three records, kept apart:
- The HOSPITAL'S RULE: how offs are counted (`OrgSetting` 'attendance.offCounting': FIXED the same
  days for everyone, FLEXIBLE on any day as many as the month has of the chosen weekdays, CLASSIC
  "as before" for hospitals that existed) and on which weekdays (`Organization.weeklyOffDays` = the
  days chosen last; none has always meant Sunday). Both keep the month each choice started in
  (`OrgSetting` rows '<key>.months'): a change starts with this month or the next and never
  changes earlier months.
- A PERSON'S OWN RULE: `Worker.weeklyOff` (same history shape; null = the hospital's rule), for
  people who differ (a fixed other day, or rotating). Work shifts hold only timings.
- An OFF NOTED IN ADVANCE: `PlannedOff` (person, day, who noted it). Only for people with offs on
  any day. A label, never a rule: the counting is the same with or without it.
Never the same as: Leave (`LeaveRequest`, Attendance LEAVE), a holiday (`Holiday`), an absence.
- Server: services/attendance-calendar.js (hospitalOffRuleByMonth, calculateCalendar and its
  per-person view `calendar.forWorker(id)`, summarisePeriod, pickOffs, flexOffDays,
  effectiveStatusResolver), services/weekly-offs.js (every change, the preview, the day's list
  info), services/settings.js (month history helpers), routes/settings.js (/settings/weekly-offs*),
  routes/planned-offs.js, routes/superadmin.js (old form field goes through the same history).
- Readers that must count a person through `forWorker`: routes/attendance.js (daily list, monthly
  report, CSV, PDF, individual report), services/employee-days.js (employee page), routes/analytics.js,
  routes/ai.js, and through getEffectiveAttendance: routes/nabh.js, routes/reports.js, routes/ai.js.
- Screens: admin-weekly-offs (Settings › Weekly offs: rule, people, check before saving, history),
  admin-settings (link), admin-attendance (OFF / WEEKLY OFF / noted by), admin-employee (badge),
  supervisor-attendance (off today not ticked, strip, "Note an off"), superadmin-dashboard (field
  removed, note).
- Rules for a change here: a month the hospital counts as CLASSIC is counted as before for
  everyone (own rules rest there and are refused until the hospital's rule changes), with the same
  supervisor list as before; past months never change; who is off is decided per person; every
  query carries the hospital's id. One writer for the counting and the days: services/weekly-offs.js
  (the old PUT /settings/attendance.offCounting and the owner's form go through it).
- The usual rule (owner 2026-12-31, the start of every new hospital): as many offs as the month has
  Sundays, on any day; unused ones end with the month; only the days beyond them lower the paid days.
  Settings: offCounting FLEXIBLE, unusedOffs LAPSE, holidayOnOffDay BOTH, leavePaid MARKED.
- LEAVE BEYOND THE OFFS (`attendance.leavePaid`: ALL, MARKED = only `note` 'PAID_LEAVE', NONE): an off is
  used up first, unpaid Leave before paid Leave. `daysNotPaid` = days not worked that are neither an
  off, a holiday nor paid Leave; shown in the report, CSV (last column), PDFs and the employee page.
- Tests: test/integration/weekly-offs-month-rule.int.test.js (28 to 31 days, joining, leaving, Leave),
  weekly-offs.int.test.js (hospitals A-D, changes, every screen),
  weekly-offs-admin.int.test.js, planned-offs.int.test.js, attendance-off-counting.int.test.js,
  test/attendance-month-summary.test.js, test/admin-weekly-offs-page.test.js,
  test/supervisor-off-today.test.js, e2e weekly-offs-admin.spec.js and floor-rosters.spec.js.

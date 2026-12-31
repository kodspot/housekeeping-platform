# January 2027 release: review notes for the owner

Production runs the version of 19 October 2026 (commit `9684978`). This release brings
everything merged to `dev` since then: pull requests #12 to #298 (sections 1 to 6 were written
for #12 to #248; section 7 covers #249 to #298 and is the newer one where they differ; section 9 is about a hospital
in attendance mode Advanced, the live one, and wins over all others). The December candidate
(`docs/release-2026-12.md`, #12 to #97) was never released; its points are kept here where they
are still true. This page says what a working hospital will notice, what was checked and how,
what only you can check, and how the release and a roll-back go.

Nothing here has been done on production. The release happens only on your explicit OK.

## 1. What existing users will notice on day one

The live hospital keeps its way of working: floor check-in and vacant rooms stay off for
hospitals that already exist (section 2). Its places use the Morning, Afternoon and General
rounds. The Evening and Night rounds have times there but no place uses them, so they are never
counted as missed (section 10).

**Supervisors (phone)**
- After Submit the screen says "Cleaning Saved!" at once; the record and photos are kept on
  the phone and sent in the background. "1 room waiting to send" shows until it is sent.
  Closing Chrome does not lose it. Photos are shrunk to 800 px on the phone ("Preparing photo
  1 of 3"). If Android closes Chrome while the form is open, photos and ticks come back.
- The waiting note tells the truth: in a dead zone every waiting room says "No network", not
  only the oldest; a hospital Wi-Fi sign-in page no longer makes a waiting room look "Sent to
  the office"; if the phone cannot store the record the screen says it is NOT saved and to
  press Submit again (pressing again never makes a second record). A room saved while another
  is uploading is sent right after it. Expired drafts and their photos are deleted.
- With no network, the scan and cleaning screens open for rooms opened since the last sign-in;
  other screens need the network and the offline note says so. Logout warns when records are
  still waiting on the phone.
- Night round: a room cleaned after midnight can be cleaned in the next night's round, and a
  second cleaning in the same night is refused. After 06:00 last night's round can still be
  sent late with a reason (offered at the end of the round list). If the round changes while
  the cleaning screen is open, the late-reason box shows before anything is sent.
- Attendance: each floor keeps its own list; "today" works between midnight and 5:30 am
  (production refuses it as "future date"); the date starts on India's date on any phone; the
  floor picker lists only active floors; half-day and leave buttons show the tapped choice;
  break buttons work for every break the hospital set up; a failed load no longer drops an
  advanced-mode hospital to "basic" for that visit.
- Tickets: Urgent first; the first new ticket pops up when the list was empty; open tickets
  stay listed at any age (production hides those older than 30 days); nursing and rejection
  alerts open their ticket; the bell chimes once per new notification, not on every page.

**First sign-in (new):** an admin or supervisor the super admin creates, or whose password the
super admin resets, chooses their own password at the first sign-in. Existing users: no change.

**Admins**
- A new **Settings** page (section 2). Changing a setting asks for the password again.
- Dashboard "today" tiles count today only; on production the attendance tiles show
  yesterday and floor and supervisor coverage add yesterday's rosters.
- **The completion percentage changes** (each is a correction; see `BUGS.md`):
  - During the day it counts only rounds that have started (R2); before the first one the tile
    says "No round has started yet today". End-of-day and past figures are as before.
  - In Analytics it counts required rounds done, not every record (R5); the true (lower)
    figure shows where extra records hid missed rounds.
  - "Weekly" rooms are due once a week (R4); the Evening round is listed and drawn (R6).
  - Night round: the period report still files a cleaning done after midnight under the next
    calendar day, so with R5 some nights can show as missed (rehearsal: 73% → 68% for the
    night demo hospital; section 6). Today's overdue list and Problem Locations already treat
    a night as one night (N5).
- "Cleaning Activity" and the PDF daily trend put each cleaning on the right day (production
  counts cleanings before 11:00 am on the previous day). Totals do not change. The chart title
  says 30 days; "This Week" works on Sundays; "This Year" shows the heatmap's last 90 days and
  says so; report periods over 366 days are refused with a message.
- Exports are complete: attendance CSV (stopped at 10,000 rows, later days showed Absent),
  cleaning CSV (stopped at 5,000), Employee 360 (stopped at 500). The organisation PDF lists its
  problem locations and prints "Floor 1 > Room 01". Every export of personal data is recorded in
  the audit log; its date filter uses India days and more actions have readable names.
- Tickets: a complaint the admin reopened stays open; a complaint the patient rejected is not
  counted as resolved (NABH, analytics); an un-assigned In Progress ticket goes back to the
  pool; a deactivated supervisor's tickets can be edited; a ticket fixed again lists only the
  new crew. A visitor complaint's photo is saved (production drops it).
- Attendance: hours of a worker without a work shift (and supervisors' own punches) are
  measured against the hospital's default work shift, not a cleaning round's times, so late and
  overtime figures change. A break without a clock-in no longer changes the day; night breaks
  after midnight are deducted; a grace of 0 minutes stays 0; Assign Workers saves exactly the
  ticked workers; admin edit keeps breaks in time order and puts an after-midnight check-in on
  the morning after; India dates and times on a computer in another time zone.
- Workers: lists give up to 1,000 (stopped at 100). A worker with attendance, punches or leave
  can no longer be permanently deleted (stays archived). "Add several at once" for rooms and
  workers. A supervisor's login and linked worker are saved together.
- Printed QR cards show the address the QR encodes; printing works above 500 rooms; floor
  posters print in every attendance mode except "off". A day-1 checklist shows on the admin
  home only until a hospital is set up. Photos older than 30 days can be opened.
- AI assistant: counted totals, the dashboard's completion %, "yesterday", weekdays and dates
  understood, full names matched. NABH states its score plainly ("Excellent: 90% or more of
  scheduled rounds done"); equal figures keep a fixed order.

**Super admin**
- The New Organization form creates the hospital it describes; the worker form saves workers
  with no e-mail or employee ID; the Admins and Supervisors tables show the hospital.
- Delete names the hospital, asks for its address, and can be undone. A failed "Reset all data"
  unlocks the hospital. Your own row cannot be switched off. Addresses that are the app's own
  paths are refused. Editing a user no longer moves them to another hospital by accident;
  supervisors are not moved at all. AI cost is saved per million tokens (was 1,000× too high).

**Visitors and workers**
- A complaint or nursing report sent twice (weak network, two taps) is saved once. A nursing
  report or a worker's QR attendance saved offline stays on the phone until the server answers;
  QR attendance is also sent when the page next opens. A proxy or Wi-Fi page shows one plain
  message instead of a code error.

**Under the surface**
- Photos, selfies and guest complaint details are no longer deleted after 30 days (your decision
  of 5 Dec 2026). Photo addresses carry a 6-hour photo-only key instead of the sign-in key, and
  stop working when the login ends (old cached pages keep working).
- Request limits really apply (on production they never did): 1,000 a minute per signed-in
  user, per network address for everyone else; public pages also share 300 a minute and page
  loads 1,200 a minute per address. See 4a.
- Fixed: names with quote marks running code in another browser (also on five visitor pages);
  linking a worker to another hospital's work shift; sign-in listing an e-mail's hospitals
  before the password is right; admin-key tries avoiding the login limit; every AI query now
  also filters by hospital.
- Guards for the server all hospitals share: uploads capped while in flight, one heavy report
  per hospital and two in all (the page retries by itself), photo decoding memory capped,
  time-outs on calls to the photo bucket.
- A cleaning sent twice at the same moment is saved once; phone records are judged late by when
  the request arrived, not when its photo upload finished.
- Supervisors' Aadhaar and blood group are encrypted like workers' (on their next save); a wrong
  `DATA_ENCRYPTION_KEY` is logged at start. Node 22, bcrypt 6, graceful shutdown on deploys;
  `/api/health/live` shows the `commit`.

## 2. What stays off until you switch it on
- **Floor check-in** (supervisor scans the floor poster before cleaning rooms there), with its
  choices: selfie on the first check-in of the day, a room's QR does not count as the floor
  check-in, a check-in lasts until the end of the supervisor's work shift.
- **Vacant rooms** (supervisor marks an empty patient room; its rounds are not required).

Hospitals created after the release start with both on. Each change is kept in the audit log.

## 3. How this was checked

| Check | What it shows | Result |
|---|---|---|
| Upgrade rehearsal (`node e2e/upgrade-rehearsal.js`, 28 Dec, final dev `c90e271`) | Production's own code builds three demo hospitals with 12–14 days of history and starts a working day; the database is upgraded; the day carries on; an old cached cleaning page submits; 90 screen answers compared; every screen opened; the old version started again | No problems; see 3a |
| Unit and database tests | Rules, calculations, saved screen answers, every id path refuses another hospital | 838/838 in India time; UTC 837/838, the one a timing flake in a test (fixed in #249, the app unchanged; 3 reruns passed) |
| Browser journeys (CI, every pull request) | Supervisor phone with photos, no network, slow 3G, Wi-Fi sign-in pages; admin forms; onboarding; every screen opens | 74 pass, 4 skipped (the Android-only ones) on a fresh database, final dev, 28 Dec; also on every pull request |
| 2 GB Android emulator | The combined phone changes (#236 to #241) on a 2 GB phone, Chrome closed mid-send, offline | 4/4 (28 Dec) |
| Release review of `dev` against `main` | Read-only review from five angles | Findings fixed in #240 (and #238) |
| Independent review | A second reviewer for every fix group before merge | Recorded in each pull request |
| Load check (#243) | 10 hospitals × 90 days, 2 cores, 5 database connections, busy peak | See 3b |
| Dev check after every deploy | Dev runs the deployed commit; every screen opens there | Passing |

### 3a. Upgrade rehearsal (28 Dec 2026)
- 90 answers for three hospitals (one with a round over midnight): 66 identical, 24 differ,
  all from changes in section 1:
  - dashboard: a new `upcoming` count per round (3); room history: today's round not yet
    started shows "upcoming", not "not cleaned" (3);
  - analytics report: the Evening round listed (2); the night hospital's period figure 73% →
    68%, 74% → 71% in an earlier run on other random data (rounds done, R5, with the night-date point in section 1);
  - daily trend: cleanings on the right day (3);
  - a new empty field `clientRef` on cleaning records (6) and tickets (3);
  - audit log: the comparison's own sign-ins (3).
- The working day carried over: same login, the three present workers, the morning photo
  opens, the morning's room refused as a duplicate, the ticket resolved, the workers punched
  out, both cleanings counted. A phone still showing production's cleaning page submitted a
  room and saw its success screen; saved once with its photo, no script errors.
- Going back: production's version, started again on the upgraded database, answers all 90
  screens, keeps the login and refuses the room cleaned on the new version as a duplicate.
- Speed on the same data: the slowest answer after the upgrade took 240 ms (the city demo dashboard).
- Database changes since production only add (each file read; no existing row is changed):
  - `20261207000000_add_cleaning_client_ref`: empty column + index on cleaning records (the
    phone's record number, so a resend is saved once).
  - `20261207120000_add_org_settings`, `20261223120000_add_floor_check_in`,
    `20261223130000_add_room_vacancy`: three new tables (settings, check-ins, vacant rooms).
  - `20261228100000_add_ticket_client_ref`: the same empty column + index on tickets.
  - `20261228110000_add_user_must_change_password`: a yes/no column on users, "no" for all.
- No new line is needed in production's `.env` (see 4i).
- Repeated on 29 Dec 2026 with pull request #264 (the owner's review of 29 Dec) on top of `dev`:
  no problems; again 90 answers, 66 identical, 24 differ, the same kinds as above; the old
  version still answers all 90 screens after a roll-back. #264 changes no database table. What
  users will notice from #253 to #264 is not yet written into section 1.

### 3b. Load check (28 Dec 2026, a dev PC)
At a busy peak, 10 hospitals with 90 days of history gave multi-second answers, memory up to
about 800 MB (production's limit is 400 MB) and a few failed photo submissions (the phone
retried them). #243 cut the worst: worker list 3,382 → 25 ms (median), photo submission
37.8 → 7.3 s (slowest 5%), failed submissions 10 → 1. #246 removed the same problem from the
cleaning list (the slowest query at 50 hospitals), #247 lets a photo submission wait up to 10 s
for a database connection (a busy database now answers "try again"), #248 keeps paging stable.
What is left is in section 6.

## 4. What only you can check before the release

a. **Request limits in production's `.env`.** Look at `RATE_LIMIT_MAX` and
   `ADMIN_RATE_LIMIT_MAX` (no secrets). If `RATE_LIMIT_MAX` is below about 300, raise it or
   remove the line (default 1,000): phones on the hospital Wi-Fi share one address for sign-in
   pages and files, and the limit starts working with this release.
b. **Photo deletion.** Production's code still starts the 30-day photo deletion job. Open one
   cleaning photo older than 30 days on production to confirm what you expect.
c. **A real Android phone on dev** (10 minutes): as a demo supervisor clean one room with two
   photos; once more in flight mode, switch it off and see it sent; open a bell alert.
d. **Read the supervisor screens on dev** for wording: the waiting note, "No network", "NOT
   saved", the logout warning, the first-login password form.
e. **Tell the supervisors** what they will see (section 1), and tell every admin or supervisor
   you create or reset from now on that they will choose their own password at first sign-in.
f. **Uptime alert** (UptimeRobot), so you hear about an outage after the release.
g. **`DATA_ENCRYPTION_KEY`.** Production refuses to start without a valid one, so it is set; do
   not change it. After the release, the app log must show no `[encryption]` error.
h. **Supervisors cannot be moved between hospitals** from the super admin's edit form. Tell me
   if you rely on that.
i. **`.env`: nothing new is needed.** New optional names: `S3_ENDPOINT`, `S3_REGION` (only to
   move photos off R2), `LOG_LEVEL`, `S3_REQUEST_TIMEOUT_MS` (tests). `GIT_SHA` is set by the
   deploy. The app now warns at start if `APP_URL` is missing (QR cards print it).
j. **Questions to answer before the release** (numbers from section 4 of `MASTER_SAAS_PLAN.md`,
   kept on your PC): 1 (production backups, and the dump before migrations, see 5), 2 (the
   production readings), 3 (how photo deletion is stopped today), 4, 5 (has a snapshot restore
   been tested), 7, 17 (keep workers with history archived), 40 (no production hospital uses a
   reserved address), 50 and 51 (the first-login rules that ship with this release).

## 5. Release and roll-back

**Release** (after your OK): a pull request from `dev` into `main`. The production deploy runs
all tests again, applies the database changes with the new image while the old app keeps
serving (a failed migration leaves the running app untouched), then replaces the app. If the
new app is not ready within 120 seconds, the deploy puts the previous one back by itself.
Caddy's settings changed, so it restarts once for a few seconds. Caddy only learns to wait for
the app during a restart with this release, so users may still see errors for 10 to 20 seconds
this time; from the next release on, requests wait a few seconds instead.

**Not yet in the production deploy:** a database dump before the migrations. The dev deploy
does this since #209 and stops if the dump fails; production's `deploy.yml` does not. The same
lines are ready in pull request #299 (tested, not merged): it needs your OK (question 1).
Without it, the only copy from before the migration is a GCP disk snapshot, which has never
been restored (question 5).

**After the release:** `https://app.kodspot.in/api/health/live` must show the new `commit`;
open the dashboard, one cleaning record with photos, the attendance page; ask a supervisor to
submit one room.

**Roll-back later, if needed:** the workflow "Go back to the version before" (section 9d). **Never go back by reverting the
merge on `main` and deploying:** the older version, started the usual way, deletes every photo older than 30 days
half a minute after it starts, also those the new version kept. The workflow starts it with that switched off. The database changes stay; the rehearsal
shows the old version runs on the upgraded database and sees work done on the new one. The old
version does not know the first-login flag, so users created meanwhile sign in with the
password you gave them.

**Before a roll-back:** records waiting on supervisors' phones (the phone outbox, new in this
release) are sent only by the new pages. Ask supervisors to open the app on network until no room
is waiting to send, then roll back; otherwise those rooms show as missed until the next update.

**Since these notes were written (28 Dec, #251-#257):** hospital admins change their own logo and
contact details (Settings → Hospital details); the fixes of BUGS.md section P. The upgrade
rehearsal (3a) was taken on c90e271 and must be run again on the final release candidate.

**When:** Saturday evening: lowest activity, Sunday to watch real use, and you are available.

## 6. Left for after this release
- Package upgrades as their own release: Fastify 5, zod 4, nodemailer (questions 6 and 48).
- Scale, before about 10 hospitals (questions 49, 54, 55): the same whole-table count in the
  analytics report, NABH, duty roster and work shifts; the dashboard's worker performance reads
  the whole history; memory above 400 MB during report bursts; normal analytics share the
  heavy-report queue; at 50 hospitals on one small server the 5 database connections run out.
  The server size and moving heavy reports out of the web process are decisions for the
  server move.
- Night dates: the period report, past-date views and the PDF still file an after-midnight
  cleaning under the next calendar day (N5 rest); which date a night shift's attendance
  belongs to is your decision (N6, question 12).
- Production backups you control: nightly dump, weekly restore check, off-server copy
  (question 1), unless done before the release.
- Your decisions on pay rules, offline choices and smaller product points (sections B to G of
  the questions); behaviour stays as it is until you answer.
- Smaller open findings (`BUGS.md`): overlapping
  breaks in admin edit (A28d), HEIC photos refused only after upload (C8b), the Submit bar that
  does not stay at the bottom (U7).

## 7. Added 29 to 31 Dec 2026 (pull requests #249 to #298): attendance, weekly offs, the open points

Sections 1 to 6 were written on 28 Dec for #12 to #248. This section covers what came after
and answers the seven release questions of 30 Dec. Where it differs from an earlier section,
this section is the newer one. Nothing here has been done on production.

### 7a. Is the dev version ready?

Ready to be reviewed by you for release. Nothing known blocks it. Before your OK:
1. Your own test of dev (the checklist is in the final report of 31 Dec).
2. Pull request #299: the production deploy takes a database dump before it changes the
   database. It is not merged; it needs your yes because it changes how production deploys.
3. The production facts in 7g, because three first-day points depend on them.
4. No hospital should be moved to attendance mode "Advanced" yet (BUGS.md Z11).

### 7b. What the current hospital sees differently on the first day

The hospital keeps its counting ("As before"), its work shifts, its rounds; floor check-in and
vacant rooms stay off. Past months and their reports do not change. Besides section 1:

**Supervisors (phone)**
- Attendance, Save: only the people she changed or marked new are written. A mark an admin
  corrected cannot be overwritten by her Save. Changing a saved mark asks for a reason and
  keeps the old value in the history.
- Attendance on a holiday from the hospital's holiday list: nobody is ticked Present at the
  start; a banner names the holiday. She ticks who works. "All Present" still works after a
  question. (On production a quick Save marked the whole team as working on the holiday.)
- Cleaning form: one new line, "Extra cleaning: this room was already cleaned in this round".
  A second record for the same room and round is refused as today, and the message now says
  how to record it as an extra cleaning with a reason (spill, discharge, complaint, other).
  Extra cleanings are listed with their reason and never count as a round done.
- If the hospital uses clock times (attendance mode Semi or Advanced, see 7g): the start time
  is saved with the mark; clocking out never changes Present to Half day by itself (the page
  asks); "Clock out all"; a finish entered later or assumed at the shift's end is labelled.
- A supervisor is no longer pre-ticked as one of the cleaners of a room.

**Admins**
- Settings has a row "Weekly offs" with the link "Set weekly offs". It shows "As before" and
  changes nothing until the admin chooses (7e).
- Overtime (only where clock times are used): counted when a person stays at least 1 hour
  after the shift's end (setting "Overtime counts after"). Coming early is recorded, not
  overtime. On production every minute over the expected hours showed as overtime.
- Workers page: a notice names people added this month without a joining date, so the admin can
  enter it. New people join today unless a date is entered. There is no button that fills dates
  in bulk: a date filled in for someone added earlier would change finished months.
- An employee's page for a supervisor: her floors of the day, rooms recorded, records the
  server refused (which room, why, when she pressed) and rounds that were due on her floors
  and ended with no record.
- Monthly attendance PDF: the column and totals say "Weekly offs" where they said "Sundays"; a
  line says what payable days include. Individual PDF: the remark says which off it was.
- Holiday list: the "India holidays" preset no longer adds Holi, Dussehra and Diwali with a
  fixed date (their dates change every year); it says so and the admin adds them.
- Terms page: photos are kept at least one year (it said 7 days; the Privacy page and the
  product already said one year).

### 7c. What is backed up, and the way back

- Before the release: with #299 the deploy itself takes a database dump on the server one
  minute before the database changes, checks it can be read, and stops if it cannot. Without
  #299 the only copy is the GCP disk snapshot (never restored so far): then take a snapshot by
  hand just before the release.
- Photos are not touched by the release (they are in the photo bucket; no change to it).
- The database changes only add: since section 3a, five more, all empty for existing rows:
  `20261230100000_add_attendance_shift_rule`, `20261230110000_add_attendance_finish_assumed`,
  `20261231100000_add_worker_weekly_off`, `20261231110000_add_planned_off` (new table),
  `20261231120000_add_cleaning_extra_reason`. No existing row is changed.
- Way back: the workflow "Go back to the version before" (section 9d). **Never go back by reverting the
  merge on `main` and deploying:** the older version, started the usual way, deletes every photo older than 30 days
  half a minute after it starts, also those the new version kept. The workflow starts it with that switched off. The old version
  runs on the upgraded database (rehearsed again, see 7f). Work done on the new version stays.
  What the old version does not know and simply ignores: extra-cleaning reasons (it shows
  those records as ordinary records), offs noted in advance, a person's own weekly off, the
  new settings. A dump is only needed if the database itself is damaged; restoring one loses
  the work done after it, so it is the last resort: `docs/backup-and-restore.md`.

### 7d. Phones: can waiting records be lost, will people sign in again?

- Cleaning records: production's version keeps none on the phone. A record is sent when
  Submit is pressed or it is not saved at all, so there is nothing this release could lose.
  Release when no one is in the middle of a form (see 7f).
- Attendance marked by workers through the room QR without network (only where that is
  used): production's page keeps these marks in the phone's browser. The new page reads the
  same store in the same form and sends them the next time it opens or the network returns
  (production's page sent them only at the moment the network came back).
- Sign-ins are kept. The rehearsal signs in on production's version, upgrades, and the same
  sign-in keeps working; also after going back. (An earlier note of mine said people would
  need to sign in again: that was wrong.)
- Phones pick up the new pages by themselves the next time they open a screen on network.
  A phone still showing an old page can submit a room to the new server (rehearsed).
- After the release records can wait on the phone (the outbox). That matters only for a
  roll-back: section 5, "Before a roll-back".

### 7e. Settings for the current hospital, in this order

Nothing has to be changed on the first day. Let the hospital work one or two days, then:
1. **Workers page: joining dates.** Only if the notice shows a name: open that person and enter
   the date. People added in earlier months need nothing.
2. **Settings > Weekly offs > "Set weekly offs" > "The hospital works every day and each
   person takes their offs on any day"** (your hospital: as many offs in a month as it has
   Sundays, on any days). It starts with the month it is switched in; do it in the first days
   of a month, before the month's report is used. Earlier months keep the old counting. The
   page shows before saving whose figures change.
3. On the same page, under "Other rules of the paid days": **"A holiday on a day that counts
   for offs" = "The holiday, and the off is still given"**, so the offs equal the month's
   Sundays also when a holiday falls on a Sunday.
4. Leave **"Offs not taken by the end of the month" = "Are paid"** and **"Weekly offs are
   paid days" = on** as they are, unless the hospital says otherwise.
5. Only if clock times are used: Work shifts, each shift, **"Tea and lunch breaks are" =
   "Part of the paid day (nothing is cut)"** (a 9 to 5 shift then counts 8 hours), and
   Settings, **"Overtime counts after" = "1 hour"** (it starts as 1 hour).
6. Later, when you want them: floor check-in and vacant rooms (section 2).

### 7f. When and how to release, and what to watch

- When: an evening with the least activity, between rounds, not on the last or first day of a
  month, with you free the next morning. Section 5 suggested Saturday evening; it still holds.
- How: merge #299 into dev first (if you agree). Then one pull request from `dev` into
  `main`, opened only on your explicit OK. The deploy runs every test again, takes the dump,
  changes the database while the old app keeps serving, then replaces the app; if the new app
  is not ready in 120 seconds it puts the old one back by itself.
- Watch, in this order: `https://app.kodspot.in/api/health/live` shows the new `commit`, and
  under `served` the requests answered and `errors5xx: 0` (new: the server's own count since
  it started); the dashboard opens; one cleaning record with its photo opens; the attendance
  page opens with today's marks; a supervisor submits one room and sees "Cleaning Saved!";
  next morning the first attendance Save and the first round.
- Checks on the final code (31 Dec 2026, dev `c5bd180`, the same files that were tested):

| Check | Result |
|---|---|
| Unit and database tests | 1,197 of 1,197, in UTC and in India time |
| Code checker | 275 warnings, as before (no new one) |
| Browser journeys | 99 pass, 4 skipped (the Android-only ones) |
| 2 GB Android phone (emulator) | 3 of 3: one room with 5 photos on 3G; Chrome closed by Android with a record waiting; Chrome closed while the camera is open. Chrome's memory at most 254 MB |
| Upgrade rehearsal, run twice | Production's version makes three demo hospitals and starts a working day; upgrade; the day carries on with the same sign-in; an old cached cleaning page submits; going back works. 90 answers compared: 53 identical, 37 differ, every one a new field or a correction already listed in sections 1 and 3a. For all 22 people of the three hospitals every existing figure of the monthly attendance report is identical; four new fields are added. The monthly CSV keeps its columns and values and gets six new columns at the end. First run: one first request to a dashboard took 309 ms (111 ms before); second run: no problems (246 ms) |
| Independent review | 12 reviewers on #288 to #297; about 20 findings, none about the separation between hospitals; fixed in #298, #288, #289 (BUGS.md Z12) |
| CI on every pull request | The three required checks green on each before its merge. Three checks failed first for reasons outside the change and passed when run again (BUGS.md X9, K3, K5) |

### 7g. Facts needed from production, and the screen that shows each

| Fact | Where to read it | Why it matters |
|---|---|---|
| Attendance mode (Off, Basic, Semi, Advanced) | Super admin > Organizations > the hospital > Edit | Semi or Advanced: the clock-time points in 7b apply. Advanced: read BUGS.md Z11 first |
| Weekly off days | The same form | They become the starting days on the new Weekly offs page |
| "Allow Duplicate Cleaning" | Admin > Cleaning records, the settings box | On: a second record is accepted as today and the Extra line is optional. Off: the second record needs a reason |
| Work shifts and their breaks ("Auto-deduct" or "Manual breaks" on each shift) | Admin > Work shifts | Decides step 5 of 7e |
| Holiday list of 2027 | Admin > Attendance > Holidays | The holiday rule in 7b starts on the first listed holiday |
| `RATE_LIMIT_MAX`, `ADMIN_RATE_LIMIT_MAX` | Production's `.env` (names only, no secrets) | Section 4a |
| One photo older than 30 days opens | Admin > Cleaning records, an old record | Section 4b |
| Free disk and memory | The deploy's "release snapshot" (GitHub Actions, the last production deploy) | Room for the dump and the new image |

### 7h. Left open on purpose (your decisions; none is worse than production)

Is Regular Leave a paid day (kept as paid); a limit on how many people may be off on one day
(not built; the admin sees the coming offs); one three-way choice for floor check-in (W17);
records waiting on a phone for more than a day (M10); the items named in BUGS.md Z10 and Z11.

## 8. Release plan (31 Dec 2026; not started, waits for the owner's OK)

#299 is merged into dev. The release is the frozen dev commit named in the report of 31 Dec.

| Step | Who | Minutes |
|---|---|---|
| 1. GitHub > Settings > Secrets and variables > Actions > `RATE_LIMIT_MAX` > Update > `1000` (it is 100 today, see 10e) | Owner | 2 |
| 2. Tell supervisors: send everything, close the app, open it again after the release | Owner | 5 |
| 3. Google Cloud: a disk snapshot of the production server, wait until it is ready (the copy that survives a lost server) | Owner | 5 to 10 |
| 4. Pull request dev to main, its three checks | Claude, after the owner's OK | about 15 |
| 5. Merge: tests again, build, database dump, database changes, restart | Automatic | about 20 |
| 6. Checks below | Owner on phone and laptop, Claude on the health page | 10 |

The app is away for about 6 to 20 seconds inside step 5 (measured on dev: 6; this time Caddy restarts too).

**Checks at once, in this order:** the health page shows the new commit and `errors5xx: 0`; admin sign-in;
a phone that was signed in is still signed in; scan a printed room QR; one photo and one cleaning record until
"Sent to the office"; the admin sees it with its photo; an old photo opens; today's attendance, one mark saved;
last month's report equals a copy downloaded before the release.

**Go back when,** and it is not solved in 15 minutes: people cannot sign in; records or photos are not saved;
attendance cannot be saved; an old figure of a finished month changed; server errors keep coming. How: first ask
supervisors to let waiting rooms be sent. Then GitHub > Actions > "Go back to the version before" > Run workflow >
type `GO BACK`. It starts the version that ran before on the same data, in about half a minute (section 9d).
If the new app does not start, the deploy puts the old one back by itself within about 2 minutes.
Restoring the database is only for damaged data: 5 seconds of work in the rehearsal, but the work since the dump is lost.

**When:** the owner chose the evening of 31 December 2026, from about 19:00 (the hospital has no evening or night rounds).
The change of month and year was rehearsed (10e).

## 9. A hospital already in attendance mode Advanced (31 Dec 2026; read this one first for the live hospital)

Sections 1 to 8 were checked with hospitals in Basic and Semi. The live hospital works in **Advanced**: supervisors
mark their workers with a photo, Punch OUT is pressed for a few people only, it is paid by the day. A copy of that way of working
(invented people) showed problems, so the version named in section 8 was not ready for it. This section replaces what
sections 7b and 7e say for such a hospital.

### 9a. What was found, and what was done

- Every attendance photo has always left a clock-in in the background that no screen shows. The new clock-time
  features would have taken months of these as "came, never left": the first Save would have closed old days with
  assumed finish times, asked for start times, and asked who forgot to clock out. **Now a hospital setting decides:
  "Keep start and finish times"** (Settings page). It is **off** for every hospital that exists today and on for new
  ones. Off means: no question about times, nobody clocked in by a Save, no old day touched, no hours shown.
- One person has one mark a day, whatever round's name an admin chose in the edit form. A supervisor's change no
  longer makes a second row beside it.
- Her own first Save whose answer was lost can be sent again without "someone else changed this".
- After midnight a night supervisor stays on her night: the Attendance page opens on it and she is not asked for a
  second mark. A small button starts the new day.
- When she moves to another floor her team is offered there, ticked, as on production.
- On a listed holiday nobody is ticked Present beforehand; the Save names who is not marked.
- If the camera inside the page does not start, "Use the phone's camera" takes the photo, then a written reason.
- Night round: a second pass after midnight is accepted, also when the first one was still waiting on another phone.
  A cleaning that waited on a phone up to a week keeps the time she pressed Submit (was 24 hours).
- "Extra cleaning" shows only when the server says the room was already cleaned in this round. Where duplicate
  cleaning is allowed that never happens, so a second record is simply saved, as today.
- Last night's missed rooms show in the morning on the dashboard, room board, PDF and assistant. The period report
  counts a night on the day it began. The heatmap, the room history and the NABH report still file a cleaning at
  01:00 under the new day, as production does.
- The floor QR page never changes a mark a supervisor or the admin made. New setting **"People mark their own attendance
  from the floor QR"**: on where it was on, off for new hospitals.
- The monthly CSV has exactly the columns it has today, until offs or clock times are switched on.

### 9b. What supervisors and admins see on the first morning

**Supervisor:** the same steps and the same questions in the same order (a browser test compares them). New: "Cleaning
Saved!" at once, photos sent in the background; rooms opened before also work without network; only new or changed
marks are sent, so the second Save of the day asks nothing about workers already saved; changing a saved mark asks for
a reason (a photo taken now is the reason when the person has come after all); a mark set by the admin can only be
changed by the admin, said at the first tap.
**Admin:** the same figures for past months; new pages and menu entries (Settings, Weekly offs, Floor check-ins);
old open complaints that were hidden after some days show again.

### 9c. Which settings to use, and when

First day: change nothing. After one or two quiet days, one at a time:
1. "People mark their own attendance from the floor QR": off, if workers never do.
2. Weekly offs: 7e steps 2 to 4, in the first days of a month.
3. "Keep start and finish times": leave off while people are paid by the day and nobody records the end of work.
   If it is switched on later, days before that stay as they are.

### 9d. The way back

`infrastructure/go-back.sh`, run by the workflow "Go back to the version before" (by hand, only on `main`): starts the
image that ran before the last deploy; if it does not start, the newer one is started again. Tested with real
containers on every pull request; the database part (production's version on the upgraded data, no earlier row changed)
is part of the upgrade rehearsal. The older version deletes photos older than 30 days; it is
started with that switched off, so nothing the new version kept is lost. Limits: it works until the next deploy; rooms
still waiting on phones must be sent first.
To go forward again: run "Deploy to Production". Until the release is accepted, do not edit supervisors' accounts or switch
on new settings: the older version does not know them.

### 9e. Left as it is

- A second supervisor's different mark for the same person is kept from the first one and named (not overwritten).
- The admin's "Reset" of a day leaves its background clock-ins, as today.
- An empty mark (nobody saved it) still reads Absent after the day, as today.

## 10. Corrected facts of the live hospital, and what changed because of them (31 Dec 2026)

The owner checked the hospital's own screens. Sections 1 to 9 were written before that. What was different:
no Night round (Evening and Night only have times); four work shifts; two rounds a day for rooms and washrooms, one
(General) for corridors and nurse stations; the same round may be cleaned again and often is; a few people are clocked out;
only some of the supervisors work every day. The demo hospital "Demo Big Hospital" is now built this way (invented names)
and the upgrade rehearsal uses it. "Demo Photo Hospital", built from the older facts, stays on dev but gets no new days;
the owner can delete it there.

### 10a. Decisions looked at again

- **"Keep start and finish times" off for existing hospitals:** still right. The clock-outs that are made go on working.
- **Clock-outs and break ends never lower a mark.** Production works the day out again at a clock-out, a break end
  or a corrected time and can turn Present into Half day or Absent by the hours. This release keeps the supervisor's mark; when somebody
  is clocked out after short hours the page asks her "Present or Half day?". Days production already lowered stay as they are stored: nothing old is changed.
- **Night-round work (section 9a)** stays for hospitals that use it. Without night places no night round is counted. Two small
  things show everywhere: before 05:30 the Attendance and Scan pages stay on yesterday for a supervisor marked yesterday
  (production took no marks for the new date at that hour), and a place without a schedule also offers the ended Night round, last.

### 10b. What this last build changes

- **NABH report.** (Its score: see 10e, decided later the same day.) New: a short "How to read these figures" on the screen and in the PDF;
  the records split into rounds done, repeat cleanings and records outside the schedule; places never cleaned are named;
  "Recorded by a Supervisor" in place of "Supervisor Verification" and "Cleaning Staff" in place of "Active
  Workers" (the old words said more than the app knows). The page starts with periods that end yesterday, so an unfinished day does not lower them.
  **The attendance figure changes:** finished days only; for people who come only at times see 10e.
- **A changed cleaning schedule is written in the audit log** (old and new). Past percentages are counted with today's
  schedule, as on production, so a change moves them; now it can be seen why.
- Room form: "How often" asks only daily or once a week; how many times a day follows from the ticked rounds.
- Buttons with pale text on a white page can be read; a saved assistant answer shows when it was given; the assistant says
  how many places were cleaned at least once; photo lists load a photo when it is scrolled to; the audit log's filters no
  longer read every row; the photo tab shows 500 instead of 200 a day and says so.

### 10c. Pay

The upgrade rehearsal now compares every person's present, absent, leave, half and paid days in the three last complete
months and the month so far, on production's version and on this one. All are the same.

### 10d. Memory and number of hospitals, measured on this version (31 Dec 2026, a dev PC, app held to 2 cores)

- **One hospital of this size** (150 cleanings a day, 240 days, 36,000 records), both versions in a container with
  production's 400 MB limit: highest use 268 MB on this version and 264 MB on production's, after the dashboard five times, all
  reports of 30, 90 and 200 days, and five reports at once. Neither was stopped.
- **15 hospitals on a normal busy day** (each making about 400 cleanings a day, 90 days of history): highest use 258 MB,
  dashboard 0.2 s and saving a cleaning 0.2 s for 95 of 100. No errors.
- **15 hospitals far busier than that, 10 asking for five 90-day reports each at the same moment:** nothing failed on the everyday
  screens and every cleaning was saved, but slowly (4 s), many reports answered "busy, try again", and memory went to about
  800 MB. With production's 400 MB the app would be restarted. Three such hospitals, one asking for all reports at once: 498 MB.
- So: today's server is enough for this hospital. **Before the third hospital, or a much bigger one, raise the app's memory limit
  to 1 GB** (check the server's own memory first), and repeat this measurement.

### 10e. The last changes before the release (evening of 31 December 2026)

- **NABH: the result is for the rooms and areas in use** (owner, 31 Dec, in place of his decision of 23 Dec). It is counted on the
  days on which the hospital records its empty rooms, from the first full day after "Vacant rooms" is switched on.
  Before that nobody knows which rooms were empty: the report then gives the rounds done, a percentage for areas that cannot
  be marked empty (corridors, washrooms, nurse stations), and "On days with a cleaning" (of a room's rounds on the days it was cleaned
  at least once, how many were done), and says why patient rooms have no percentage. Nothing is estimated.
- **Starting "Vacant rooms":** after a few quiet days, best on a morning: Settings > Cleaning > Vacant rooms. On the first day the supervisors
  mark each empty room once (scan, "Room empty (no patient)", one photo). It stays empty until "Patient is here now".
- **NABH attendance:** a day without a mark is an absence only for somebody marked on 3 or more of the 7 days before it. People
  marked only at times (interns, a worker sent elsewhere) are left out on the other days; the report says how many. Attendance
  reports, exports and paid days are not touched.
- **The change of year was rehearsed** with the clock moved, on version `b46e769`: upgrade at 19:15 on 31 December, midnight, and the
  morning of 1 January on the real pages. December's and January's paid days are the same as on production for all 59 people, and the
  attendance files are identical. A room recorded at 23:50 and sent at 00:05 is filed on 31 December, once. On the 1st of a month the
  NABH page opens on the month that ended. As on production: holidays do not repeat by themselves (enter the 2027 list), and an
  Attendance page left open overnight still shows yesterday, so open it fresh in the morning.
- **Several big reports at once:** one runs at a time for each hospital. The page now waits for its turn (up to about 35 s)
  before it says "busy". Production runs them all together.
- **Cleaning export over a long period** takes longer than on production because it is complete: production stops at 5,000 rows without
  saying so.
- **Request limit:** production's `RATE_LIMIT_MAX` is 100 a minute (seen in its public answers), and there all signed-in users share it.
  In this version each user has their own allowance, photos included. 1000 (the default, as on dev) keeps an admin with many photos from waiting.

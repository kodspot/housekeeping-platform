# January 2027 release: review notes for the owner

Production runs the version of 19 October 2026 (commit `9684978`). This release brings
everything merged to `dev` since then: pull requests #12 to #248. The December candidate
(`docs/release-2026-12.md`, #12 to #97) was never released; its points are kept here where they
are still true. This page says what a working hospital will notice, what was checked and how,
what only you can check, and how the release and a roll-back go.

Nothing here has been done on production. The release happens only on your explicit OK.

## 1. What existing users will notice on day one

The live hospital keeps its way of working: floor check-in and vacant rooms stay off for
hospitals that already exist (section 2). It runs a Night round (8 PM to 6 AM), so the
night-round fixes below apply to it.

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
does this since #209 and stops if the dump fails; production's `deploy.yml` does not. Adding
the same lines needs your OK (question 1). Without it, the only copy from before the migration
is a GCP disk snapshot, which has never been restored (question 5).

**After the release:** `https://app.kodspot.in/api/health/live` must show the new `commit`;
open the dashboard, one cleaning record with photos, the attendance page; ask a supervisor to
submit one room.

**Roll-back later, if needed:** revert the merge on `main` and let the deploy run (the dev
deploy of 28 Dec took 17 minutes with its tests). The database changes stay; the rehearsal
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

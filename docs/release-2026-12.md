# December 2026 release: review notes for the owner

Production runs the version of 19 October 2026 (commit `9684978`). This release brings
everything merged to `dev` since then (pull requests #12 to #97). This page says what a
hospital that is already working will notice, what was checked and how, what only you can
check, and how the release and a roll-back go.

Nothing here has been done on production. The release happens only on your explicit OK.

## 1. What existing users will notice on day one

The live hospital keeps its current way of working. Both new features that change how people
work are switched off for hospitals that already exist.

**Supervisors (phone)**
- After Submit on a cleaning, the screen says "Cleaning Saved!" at once. The record and its
  photos are kept on the phone and sent in the background. On a weak network a small note
  "1 room waiting to send" shows until it is sent. Closing Chrome does not lose it.
- Photos are shrunk on the phone before upload (800 px, the size the server already kept), so
  uploads are much faster. While a photo is prepared the screen says "Preparing photo 1 of 3".
- If Android closes Chrome while the form is open, the photos and ticks come back.
- Attendance by floor: each floor now keeps its own list of workers. Before, opening another
  floor moved the one list to that floor.
- Marking attendance for "today" now works between midnight and 5:30 am. Production refuses
  it today as "future date".

**Admins**
- A new **Settings** page. It has two switches, both off: "Floor check-in before cleaning" and
  "Vacant rooms". Changing a setting asks for the password again.
- The "Cleaning Activity" chart and the PDF report's daily trend put each cleaning on the
  right day. On production, cleanings before 11:00 am are counted on the previous day, so
  the bars of past days will shift. Totals do not change.
- Photos older than 30 days can be opened (date pickers no longer stop at 30 days).
- The audit log shows readable names for more actions.
- In the analytics report and the NABH table, entries with exactly equal figures keep a fixed
  order (by name).
- **The completion percentage changes in four ways** (each is a correction; see `BUGS.md`):
  - During the day it counts only rounds that have started (R2). A round is missed only after
    it has ended. Before the first round starts the tile says "No round has started yet today".
    End-of-day and past figures are as before.
  - In Analytics it counts required rounds that were done, not every record (R5). Where extra
    records hid missed rounds, the true (lower) figure now shows; the table says "Rounds done".
  - Rooms scheduled "Weekly" are due once a week, not every day (R4): cleaned within the last
    six days shows as "Not due", not as missed.
  - The Evening round appears in "Round Completion Rates" and its bars are drawn (R6).
- The NABH report states its score plainly ("Excellent: 90% or more of scheduled rounds
  done") and no longer says "exceeds NABH expectations" (R13). The score is unchanged.
- The PDF report prints room names as "Floor 1 > Room 01" (the arrow printed as rubbish).
- Photos attached to a visitor's QR complaint are now saved (they were being dropped).
- A visitor complaint with a photo is limited to the same text length as one without.
- Floor check-in posters can be printed in every attendance mode except "off".

**Visitors and workers**
- No change in what they do. Complaint photos upload faster.

**Under the surface**
- Request limits now really apply (on production they never did): 1,000 requests a minute for
  each signed-in user, and per network address for everyone else. See 4a.
- Names containing quote marks can no longer run code in another user's browser.
- A hospital can no longer link its worker to another hospital's work shift.
- Photo links stop working when the login ends (password change, forced logout, suspension).
- Sign-in no longer tells which hospitals an e-mail has accounts in before the password is right.
- A supervisor's Aadhaar number and blood group are stored encrypted like a worker's (existing
  rows are encrypted the next time they are saved; nothing is rewritten at release).
- Super admin: editing a user can no longer move them to another hospital by accident;
  supervisors are not moved at all.
- The server runs on Node 22 (Node 20 is past end of life) and a patched image library.
- `/api/health/live` reports the running version (`commit`).

## 2. What stays off until you switch it on
- **Floor check-in** (supervisor scans the floor's poster before cleaning rooms there).
- **Vacant rooms** (supervisor marks an empty patient room; its rounds are not required).

Hospitals created after the release start with both on.

## 3. How this was checked

| Check | What it shows | Result |
|---|---|---|
| Upgrade rehearsal (`node e2e/upgrade-rehearsal.js`) | Production's own code builds two hospitals with two weeks of history and starts a working day; that database is upgraded to this version; the day carries on with the same logins; a phone still showing the old cleaning page submits to the new server; about 60 screen answers are compared before and after; every screen is opened; the old version is started again on the upgraded database | See 3a |
| Unit and database tests | Rules, calculations, 21 saved screen answers, every API path that takes an id refuses another hospital | 320 pass |
| Browser tests | Supervisor phone journeys with real photos, no network, slow 3G; the admin's everyday forms; every screen opens | 57 pass, 3 skipped (need the Android emulator) |
| Dev server check after every deploy | Dev runs the deployed commit; every screen opens there | Passing |

### 3a. Upgrade rehearsal result (24 Dec 2026, against the final dev)
- Of 60 screen answers for two hospitals, 46 are identical before and after the upgrade.
- The 14 that differ are all intended and listed in section 1: the dashboard and room history
  for today (only started rounds count), the analytics report (rounds done, the Evening
  round, equal rooms in name order), the daily trend (right day), one added field on cleaning
  records (`clientRef`, empty for old records), and the audit log (the comparison's own sign-ins).
- The working day carried over: same login still valid, the morning's photo opens, the room
  cleaned in the morning is refused as a duplicate, the ticket picked up in the morning is
  resolved, the workers punched in are punched out.
- A phone showing the old cleaning page submitted a room to the new server and saw its
  success screen; the record was saved once with its photo.
- Database changes in this release only add: one empty column and three new tables. No
  existing row is changed.
- Going back: production's version, started again on the upgraded database, answers all 60
  screens, keeps the login and sees the cleaning made on the new version.
- Speed with 45 days of history (about 1,000 cleaning records): no screen got slower; the
  slowest answer after the upgrade took 170 ms.
- No new setting is needed in production's `.env`.

## 4. What only you can check before the release

a. **Request limits in production's `.env`.** Look at the numbers for `RATE_LIMIT_MAX` and
   `ADMIN_RATE_LIMIT_MAX` (no secrets involved). If `RATE_LIMIT_MAX` is set below about 300,
   raise it or remove the line (default 1,000). Reason: all phones on the hospital's Wi-Fi
   share one address for sign-in pages and files, and the limit starts working with this release.
b. **Photo deletion.** The code production runs still contains the 30-day photo deletion
   job. Open one cleaning photo older than 30 days on production to confirm what you expect.
c. **A real Android phone on dev** (5 minutes): sign in as a demo supervisor, clean one room
   with two photos; then once more in flight mode, switch flight mode off and see it sent.
d. **Read the supervisor screens on dev** for wording you want changed before staff see them.
e. **Tell the supervisors** about the three things they will see (section 1).
f. **Uptime alert** (UptimeRobot), so you hear about an outage after the release.
g. **`DATA_ENCRYPTION_KEY` in production's `.env`.** Aadhaar numbers and blood groups (workers'
   and now supervisors') are encrypted only when this is set. Confirm the line is there; do not
   change its value if it is.
h. **Supervisors cannot be moved between hospitals** from the super admin's edit form any more
   (it broke their attendance). Tell me if you rely on that.

## 5. Release and roll-back

**Release** (after your OK): a pull request from `dev` into `main`. The production deploy runs
all tests again, applies the database changes first, then replaces the app. Users may see
errors for 10 to 20 seconds; Caddy restarts once for a few seconds because its settings changed.
If the new app does not become ready, the deploy puts the previous one back by itself.

**After the release:** `https://app.kodspot.in/api/health/live` must show the new `commit`;
open the dashboard, one cleaning record with photos, the attendance page; ask a supervisor to
submit one room.

**Roll-back later, if needed:** revert the merge on `main` and let the deploy run (about 10
minutes). The database changes stay; the rehearsal shows the old version runs on the
upgraded database and sees work done on the new one.

**When:** Saturday evening is the sensible slot: lowest activity, Sunday to watch real use,
and you are available.

## 6. Left for after this release
- Security items that need your decision: S2 (anyone with a room's QR can mark workers present
  in advanced mode), S9 (the server still accepts attendance when the mode is "off"), S10
  (pages of a switched-off module still open).
- Package upgrades that need code changes: Fastify 5, zod 4, nodemailer, bcrypt 6.
- Night-round bugs (N1 to N5): before the first hospital that cleans at night.
- The Submit bar that does not stay at the bottom (U7), design clean-up, server clean-up.
- More browser journeys: admin attendance edits, supervisors page, super admin forms.

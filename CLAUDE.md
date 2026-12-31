# Housekeeping platform — rules for every change

Hospital housekeeping SaaS (cleaning rounds by QR + photo, attendance, complaints/tickets,
analytics, NABH reports). One hospital live in production; built to serve hundreds.
Works in very low-network areas, so pages stay light. These rules win over any general habit.

## The main rule: the product is flexible (owner, 31 Dec 2026)
- Each hospital makes its own work shifts, with any name and any hours (8 to 10 must work too). Nothing in the
  code, texts or tests may depend on one hospital's hours, days, rooms, floors or names.
- The work shift selected for a person for a day decides that day's start, finish, late, early leaving and
  overtime. The person's usual work shift is only a suggestion. Selecting it must be quick and clear, for
  everyone together and for one person. Other hospitals have fixed work shifts: both ways must work.
- A shorter work shift is still one full paid day.
- No special weekday hours inside a work shift: the day's work shift is selected. Something hospitals do
  differently is a setting, not a rule in the code.
- Test with invented hospitals that work differently: a work shift selected each day, fixed work shifts, night
  work shifts, other Saturday or Sunday hours (`test/integration/work-shift-of-the-day.int.test.js`).

## Stack (the real one)
- One Fastify 4 app in `apps/api` (`index.js`, `src/routes`, `src/services`, `src/lib`, `src/middleware`).
- Prisma 5 + PostgreSQL 15 (`apps/api/prisma`). The production database runs in UTC: keep it so (bug R11).
- Pages: static HTML + vanilla JS in `apps/api/public` (shared `public/js/app.js`, `public/css/design-system.css`).
  No React/Next, no build step, no new frameworks or libraries without the owner's OK.
- Photos: S3-compatible bucket (Cloudflare R2 today), private, served only through `/api/images/*`.
  The database stores relative paths `/images/uploads/<orgId>/<file>`, never full URLs.
- Tenancy: every query filters by `orgId`. There is no database row-level security.
- Hospital settings: every per-hospital option is listed once in `services/settings.js` (default, and
  the starting value for new hospitals). Only admins and the super admin change them, on the Settings
  page, with the password asked again. New features put their switches there (docs/concept-map.md §7).

## Branches and releases
- Work on a branch → PR into `dev` → CI → merge → auto-deploy to https://app.dev.kodspot.in (fake demo hospitals only).
- `main` is production. Never push, merge or open a PR to `main` without the owner's explicit OK.
  Release policy: all fixes collect on `dev`, everything is tested in 2–3 full rounds, then one release.
- Urgent fix for production while `dev` holds unfinished work: branch `hotfix/...` from `main` (not from `dev`),
  the smallest fix with its failing test, PR to `main` only after the owner's explicit OK, then merge `main`
  back into `dev`. Never send `dev` to production for one fix.
- Before starting a planned step, say what will be done and get the owner's approval.

## Before editing
0. Intent check before calling anything a bug: read why the code is that way (`git log -L` / blame and the
   commit message) and walk through the real scenario on a supervisor's or admin's day. If the behaviour
   looks deliberate, or it is a business rule (pay, weekly offs, who overrides whom), ask the owner. Only a
   failing test that reproduces a real scenario proves a bug.
1. One bug or one clean-up per change. No drive-by edits, reformatting or renames outside the task.
2. Read the whole function and every caller first. Never edit from memory or a summary.
3. Start from `docs/concept-map.md`: change only the concept asked for ("supervisor's shifts" means the
   supervisor's work shift, not cleaning rounds), but check every place listed for it and run its tests,
   analytics included. Write an impact list into the PR: callers; pages calling the API; background jobs; CSV/PDF exports;
   notifications; reports, analytics and AI answers reading the same data; database fields;
   hospital settings involved (attendance mode, weekly offs, modules, night rounds); old rows already stored.

## While editing
4. Hospital wall: every query limited to the user's `orgId`; every new or changed API gets a test where
   another hospital is refused. Only SUPER_ADMIN crosses hospitals, on purpose.
5. Never destroy data in a change. Schema changes only add (new fields with defaults); no rename or
   drop in the same release; old rows must keep working; no hand-made data fixes on production.
6. API answers keep their shape: add fields, never rename or remove. Phones may run older cached pages.
   When page code in a shared JS/CSS file changes, raise its `?v=` number.
7. Dates: India time. `@db.Date` columns hold UTC midnight of the India date; `istDayStart()` is for
   timestamps only. Test just before/after midnight, Sundays and night rounds.
8. Never weaken login, role checks, input validation or rate limits. Escape all user text in pages.
   In pages: `esc(text)` for HTML and attributes; inside an inline handler's JavaScript string use
   `onclick="f('" + esc(App.escJs(text)) + "')"` (never `esc(x).replace(/'/g, …)`; bug S1).
   Secrets live only in `.env` files: never in code, logs, commits or chat.
9. No silent errors: no `catch(() => {})`; log the actual error object.

## Testing
10. Bug fix = a test that fails because of the bug first, then the fix.
11. Everything else stays identical. If a saved answer changes that the fix did not intend, stop and explain.
12. Never edit or delete an existing test just to make it pass. Change a test only when the owner changed
    the requirement, and say so in the PR.
13. Run the full suite on every change:
    - Unit: `cd apps/api && npm test`
    - Code checker: `npm run lint` (warnings only today). Add no new warnings in code you touch.
    - Database tests: start `node e2e/local-db.js` (throwaway Postgres on port 25432), then
      `INTEGRATION_DATABASE_URL=postgresql://e2e:e2e@127.0.0.1:25432/e2e npm test`
    - Phone journey: `cd e2e && npx playwright test` (starts its own database and app)
    - Real Android (this PC only, before phone-screen changes): start the 2 GB virtual phone
      `emulator -avd oldphone2gb -no-window -no-audio -no-snapshot-save`, then
      `ANDROID_PHONE=1 npx playwright test tests/android-phone.spec.js` (add `ANDROID_MEMORY_FULL=1` for a full phone).
    - API path list: `test/routes.snapshot.txt` must match the app. Only when a path change is intended:
      `UPDATE_ROUTES=1 npm test -- test/routes-snapshot.test.js`, and say so in the PR.
    - Saved screen answers: `test/golden/` must match (database test, fixed clock 17 Sep 2026). Only when a
      change to a screen is intended: `UPDATE_GOLDEN=1 INTEGRATION_DATABASE_URL=... npm test --
      test/integration/golden-screens.int.test.js`, and list the changed screens in the PR.
    - Every screen opens: `e2e/tests/pages-open.spec.js` (part of the phone journey run; also run against
      dev after each deploy by the `verify` job, read-only).
    - Before a production release: `node e2e/upgrade-rehearsal.js` (production's version makes the data,
      this version takes over; every difference it lists must be intended). Results go in `docs/release-*.md`.

## After merging to dev
14. Watch the dev deploy, check its log for new errors, and tell the owner in plain words what changed
    and what to look at.
15. `BUGS.md` and `IMPROVEMENTS.md` are the work lists: mark what a PR fixes; add new findings, never
    fix them silently.
16. Unsure means stop and ask. Every claim needs proof: file and line, or a test result.

## Phones and networks (the real users)
- Target: old Android phones (2 GB RAM, Chrome) on slow 3G. Every change must keep pages as light or
  lighter (the phone journey has data budgets) and must not raise memory use.
- Keep the owner's existing old-phone measures: camera photos capped at 800 px on the phone (the stored size; owner OK 2026-12-07), one capture at a time,
  canvas memory released right after, the offline queue. New approaches only if they are better and
  used by established products (cite the source).
- No new software, services or monitoring tools unless the owner asks.

## Words that trap
- "Shift" has four meanings: cleaning ROUND (`Shift` enum + `ShiftConfig`, UI "Round"); employee WORK
  SHIFT (`WorkShift`, hours/breaks/grace); attendance BUCKET (`Attendance.shift`, usually GENERAL);
  `Worker.defaultShift` (a round, no UI sets it). Say which one.
- "Supervisor" = a `User` (role SUPERVISOR, logs in) plus a linked `Worker` (type SUPERVISOR) for attendance.
- "Floor" is positional: the scanned room's parent / level 2 of the location tree, not `LocationType.FLOOR`.
- Attendance has many entry points (supervisor roster, self-attendance, worker QR `/a/:code`, time punches,
  admin edits). Modes off/basic/semi/advanced are set per hospital by the super admin.

## Data retention (owner decision 2026-12-05)
Nothing is deleted automatically: photos, selfies and guest complaint details are kept
(DPDP Rules 2025 rule 8(3): at least one year). A per-hospital retention setting (1 year minimum)
and a 15-day "deleted items" hold for super-admin deletions are planned.

## Docs
`PROJECT_KNOWLEDGE_BASE.md` (written 2026-07-22) is useful but partly dated; the code is the truth.

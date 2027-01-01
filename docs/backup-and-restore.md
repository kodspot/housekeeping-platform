# Database backup and restore

Written 2026-12-25. Plain steps for the owner. Commands run on the server, in `~/housekeeping-platform`.

## What exists

| Layer | What | Where | Kept |
|---|---|---|---|
| Disk snapshots | Whole server disk (GCP, production) | Google Cloud console | 2 to 3 days (owner's setting) |
| Database dumps | `pg_dump` of the whole database, every hour | `~/backups/db-<UTC time>.dump` on the server | newest 48 |
| Off-site copies | Each hourly dump, encrypted (gpg AES256, password = secret `BACKUP_PASSWORD`), with a manifest of every table's rows and fingerprint | Amazon S3 Mumbai, `<google, oracle or dev>/db-<UTC time>.dump.gpg` and `.manifest.gpg` | all |
| Pre-deploy dumps | The same dump, taken by every dev deploy just before its migrations; if it fails, the deploy stops and nothing is migrated | `~/backups/pre-deploy/db-<UTC time>.dump` | newest 5 (separate from the hourly 48) |
| Restore check | Every Sunday 03:15 India time the newest off-site copy is downloaded, restored into a scratch database and every table is compared with its manifest (without an off-site copy: the newest dump with the live database) | `~/backups/restore-check.log` | |
| Photos | Private bucket: Cloudflare R2, or Amazon S3 when the variable `PHOTOS_MAIN` is `aws` | the bucket | the other store keeps its copies |

- **Installed on dev** by the dev deploy. **Production:** from the January 2027 release its deploy takes the pre-deploy dump (#299). The hourly dump and the weekly check are installed by both deploys.
- Every dev deploy prints `newest backup: …` in its log.
- A failed backup sends the app's usual alert (Telegram / webhook) when one is set in `.env`.

**Off-site copies** are made when the secrets `AWS_BACKUP_KEY_ID`, `AWS_BACKUP_SECRET`, `AWS_BACKUP_BUCKET` and `BACKUP_PASSWORD` exist; the deploy log says `Off-site backup: on` or `OFF`. The workflow "Backup watch" fails every morning at 07:00 when the newest copy is older than 3 hours. Keep `BACKUP_PASSWORD` in a password manager: without it no off-site copy can ever be opened.

## Make a backup now (before anything risky)

    bash infrastructure/backup-db.sh

It prints `backup ok: <file>` or `backup FAILED: <reason>`.

## Check that a backup restores

    bash infrastructure/restore-db.sh check            # the newest dump
    bash infrastructure/restore-db.sh check <file>     # a given dump

    bash infrastructure/restore-db.sh check-offsite    # the newest off-site copy, against its own manifest

Or without the server: the workflow "Photo store", action `backup-check` (makes a backup first).

The live database is never written. Each table is shown as `restored / live` rows. Rows saved after the dump make the live number higher; that is expected.

## Restore everything (disaster: wrong reset, bad migration, damaged database)

Every hospital loses the work done after the dump. Tell the hospitals first.

1. Make a dump of the current state anyway: `bash infrastructure/backup-db.sh`.
2. Choose the dump: `ls -lt ~/backups/ ~/backups/pre-deploy/` (hourly dumps, and the ones each deploy takes before its migrations). If the server is lost: download the newest `.dump.gpg` from the bucket and open it with `gpg -o db.dump -d <file>.dump.gpg` (it asks for the password).
3. Prove that dump restores before the live database is touched: `bash infrastructure/restore-db.sh check ~/backups/<file>.dump` should end with `restore check ok`.
   - `MISSING <table>` lines for tables that a migration added after the dump (for example the dump is from just before a bad
     deploy) are expected: step 6 lets the app add them again. So is `EMPTY` for a table that was still empty when the dump
     was taken. Any other `MISSING` or `EMPTY` line means the dump is incomplete: choose an older one.
   - If the check says `cannot list the live tables` (the live database cannot be read), prove the dump instead by restoring
     it into a scratch database, exactly as in step 2 of "Restore one hospital" below (`restore_one`): `pg_restore` must
     finish with no error. Then remove it: `docker exec housekeeping-db dropdb -U <DB_USER> restore_one`.
4. Stop the app, keep the database running: `docker compose stop api`.
5. Replace the database (`DB_USER` and `DB_NAME` are in `.env`):

       docker exec housekeeping-db dropdb -U <DB_USER> <DB_NAME>
       docker exec housekeeping-db createdb -U <DB_USER> <DB_NAME>
       docker exec -i housekeeping-db pg_restore -U <DB_USER> -d <DB_NAME> --no-owner --exit-on-error < ~/backups/<file>.dump

   If `pg_restore` stops with an error, the database is now half-filled: repeat step 5 with the dump made in step 1 and ask an engineer.
6. Start the app: `docker compose up -d api`. It applies any newer migration itself.
7. Check `https://<address>/api/health` says `ok`, then open the dashboard and one cleaning record with photos.

## Restore one hospital only

Use this when one hospital lost rows (a wrong "reset data", a wrong delete) and the other hospitals must keep their work.
It **puts back the hospital's rows that are in the dump but missing now**. It never changes or deletes a live row and never
touches another hospital: rows the hospital changed after the dump keep their current values, and work saved after the dump stays.
Turning changed rows back to old values is a different decision: ask the owner first. Photos live in the bucket, not in the
database; a photo deleted from the bucket does not come back.

This needs an engineer and a quiet hour; never do it under time pressure. The app keeps running. Every command runs on the
server in `~/housekeeping-platform`. Nothing below prints a password.

**1. Settings and a fresh dump.**

    DB_USER="$(grep -E '^DB_USER=' .env | cut -d= -f2-)"; DB_NAME="$(grep -E '^DB_NAME=' .env | cut -d= -f2-)"
    bash infrastructure/backup-db.sh                  # the state before this procedure, in case it must be undone
    DUMP=~/backups/<file>.dump                         # the dump from before the loss: ls -lt ~/backups/ ~/backups/pre-deploy/

**2. Restore the dump into a scratch database** (`restore_one`; the live database is not touched):

    docker exec housekeeping-db dropdb -U "$DB_USER" --if-exists restore_one
    docker exec housekeeping-db createdb -U "$DB_USER" restore_one
    docker exec -i housekeeping-db pg_restore -U "$DB_USER" -d restore_one --no-owner --exit-on-error < "$DUMP"

**3. Find the hospital's id** and check the name in both databases:

    docker exec housekeeping-db psql -U "$DB_USER" -d restore_one -c 'SELECT id, name, slug FROM "Organization" ORDER BY name'
    ORG=<id>
    docker exec housekeeping-db psql -U "$DB_USER" -d "$DB_NAME" -c "SELECT id, name, status FROM \"Organization\" WHERE id = '$ORG'"

(No row in the live database is fine: the hospital itself was deleted, and step 6 puts it back.)

**4. Cut the hospital out of the scratch database.** Save this as `~/restore-one/extract.sql` (`mkdir -p ~/restore-one` first). It copies only this
hospital's rows into a schema `one_hospital`, inside the scratch database:

```sql
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('restore.org', :'org', true);
CREATE SCHEMA one_hospital;
DO $$
DECLARE
  org text := current_setting('restore.org');
  t text;
  missing text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public."Organization" WHERE id = org) THEN
    RAISE EXCEPTION 'hospital % is not in this dump', org;
  END IF;
  EXECUTE format('CREATE TABLE one_hospital."Organization" AS SELECT * FROM public."Organization" WHERE id = %L', org);
  -- Every table with an orgId column: this hospital's rows only.
  FOR t IN SELECT c.table_name FROM information_schema.columns c
             JOIN information_schema.tables b ON b.table_schema = c.table_schema AND b.table_name = c.table_name
            WHERE c.table_schema = 'public' AND c.column_name = 'orgId' AND b.table_type = 'BASE TABLE' LOOP
    EXECUTE format('CREATE TABLE one_hospital.%I AS SELECT * FROM public.%I WHERE "orgId" = %L', t, t, org);
  END LOOP;
  -- Tables without orgId: through their parent.
  CREATE TABLE one_hospital."CleaningImage" AS SELECT * FROM public."CleaningImage"
    WHERE "cleaningRecordId" IN (SELECT id FROM one_hospital."CleaningRecord");
  CREATE TABLE one_hospital."_CleaningRecordToWorker" AS SELECT * FROM public."_CleaningRecordToWorker"
    WHERE "A" IN (SELECT id FROM one_hospital."CleaningRecord");
  CREATE TABLE one_hospital."_TicketResolvedWorkers" AS SELECT * FROM public."_TicketResolvedWorkers"
    WHERE "A" IN (SELECT id FROM one_hospital."Ticket");
  CREATE TABLE one_hospital."DutyRosterWorker" AS SELECT * FROM public."DutyRosterWorker"
    WHERE "rosterId" IN (SELECT id FROM one_hospital."DutyRoster");
  -- A table added to the app later must be added above and in copy-back.sql.
  SELECT string_agg(tablename, ', ') INTO missing FROM pg_tables
   WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
     AND tablename NOT IN (SELECT tablename FROM pg_tables WHERE schemaname = 'one_hospital');
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'tables not covered: %', missing; END IF;
END $$;
COMMIT;
```

    docker exec -i housekeeping-db psql -U "$DB_USER" -d restore_one -v org="$ORG" < ~/restore-one/extract.sql

It stops with `tables not covered: …` when the app has a table this runbook does not know yet: add it (with its parent
filter) to both files first.

**5. Move that schema into the live database.** It is a separate schema, holding only copies; the app never reads it.

    docker exec housekeeping-db pg_dump -U "$DB_USER" -d restore_one -n one_hospital --no-owner \
      | docker exec -i housekeeping-db psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -q

**6. Dry run, then the real run.** Save this as `~/restore-one/copy-back.sql`. Tables go parents first (foreign keys);
for each one it checks that every row belongs to this hospital (it refuses otherwise), then inserts the rows that are
missing (`ON CONFLICT DO NOTHING`: a row that exists stays as it is):

```sql
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('restore.org', :'org', true);
DO $$
DECLARE
  org text := current_setting('restore.org');
  -- Parents before children (foreign keys).
  tables text[] := ARRAY['Organization', 'WorkShift', 'User', 'Worker', 'Location', 'ShiftConfig',
    'CleaningSchedule', 'Holiday', 'LeavePolicy', 'OrgSetting', 'CleaningRecord', 'CleaningImage',
    '_CleaningRecordToWorker', 'Ticket', '_TicketResolvedWorkers', 'WorkerAssignment', 'DutyRoster',
    'DutyRosterWorker', 'Attendance', 'PlannedOff', 'TimePunch', 'FloorCheckIn', 'RoomVacancy', 'LeaveBalance',
    'LeaveTransaction', 'LeaveRequest', 'Notification', 'LoginSession', 'AuditLog', 'AiUsageLog'];
  t text; cols text; extra text; n_dump bigint; n_added bigint; n_other bigint;
BEGIN
  SELECT string_agg(tablename, ', ') INTO extra FROM pg_tables
   WHERE schemaname = 'one_hospital' AND tablename <> ALL (tables);
  IF extra IS NOT NULL THEN RAISE EXCEPTION 'not in the list: %; add them in foreign-key order', extra; END IF;
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass(format('one_hospital.%I', t)) IS NULL THEN
      RAISE NOTICE '%  not in the dump (older than the table), skipped', rpad(t, 24);
      CONTINUE;
    END IF;
    -- Hospital wall: refuse if any row belongs to another hospital.
    IF t = 'Organization' THEN
      EXECUTE 'SELECT count(*) FROM one_hospital."Organization" WHERE id <> $1' INTO n_other USING org;
    ELSIF EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'one_hospital' AND table_name = t AND column_name = 'orgId') THEN
      EXECUTE format('SELECT count(*) FROM one_hospital.%I WHERE "orgId" IS DISTINCT FROM $1', t) INTO n_other USING org;
    ELSE
      n_other := 0;
    END IF;
    IF n_other > 0 THEN RAISE EXCEPTION '% has % row(s) of another hospital', t, n_other; END IF;
    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
      FROM information_schema.columns WHERE table_schema = 'one_hospital' AND table_name = t;
    EXECUTE format('SELECT count(*) FROM one_hospital.%I', t) INTO n_dump;
    EXECUTE format('INSERT INTO public.%I (%s) SELECT %s FROM one_hospital.%I ON CONFLICT DO NOTHING', t, cols, cols, t);
    GET DIAGNOSTICS n_added = ROW_COUNT;
    RAISE NOTICE '%  in the dump: %, added: %, already there: %', rpad(t, 24), n_dump, n_added, n_dump - n_added;
  END LOOP;
END $$;
-- Dry run: ROLLBACK keeps nothing. Real run: the same file with COMMIT on this line.
ROLLBACK;
```

    docker exec -i housekeeping-db psql -U "$DB_USER" -d "$DB_NAME" -v org="$ORG" < ~/restore-one/copy-back.sql

The dry run prints one line per table: `in the dump`, `added` (what the real run will add) and `already there`. Read it:
`added` should match what was lost (for example every cleaning record of the lost days), and other hospitals are never listed.
If it stops with an error, nothing was written. The usual cause is a foreign key: the hospital re-created something after the
loss (a worker with the same employee id, a login with the same email), so the old row is skipped and its old records
cannot point at it. Stop and ask the owner which one should stay.

When the dry run is right, change the last line `ROLLBACK;` to `COMMIT;` and run the same command again. All tables are written
in one transaction: either everything is added or nothing.

**7. Check, then clean up.** Open the hospital's dashboard, a restored day's cleaning records (with photos) and attendance.
Round times show within 5 minutes (the app keeps them 5 minutes). Then remove the copies (they hold personal data):

    docker exec housekeeping-db psql -U "$DB_USER" -d "$DB_NAME" -c 'DROP SCHEMA one_hospital CASCADE'
    docker exec housekeeping-db dropdb -U "$DB_USER" restore_one
    rm -r ~/restore-one

**Undo:** if the result is wrong, the safe way back is "Restore everything" with the step-1 dump. It also removes the work
saved since step 1, so decide it with the owner.

The table order and both files were checked on 2026-12-25 against the schema of this commit, on a throwaway database:
a hospital's rows were cut out, deleted, put back and compared row by row (all equal; a second run added nothing; another
hospital's rows were untouched; a planted row of another hospital was refused). The `psql`/`pg_dump` commands themselves
were not run there.

**Restore everything, rehearsed 2026-12-31** on a throwaway PostgreSQL 15 limited to 400 MB like production, with 98,000 invented
cleaning records, 196,000 photo rows and 300,000 history rows (197 MB): dump 1 s (7 MB file), a table destroyed, steps 5 and 6 done as
written in 5 s, every row count equal and the cleaning and attendance rows identical by checksum.

## Keys

`DATA_ENCRYPTION_KEY`, `JWT_SECRET` and `COOKIE_SECRET` must be kept in a password manager. Without `DATA_ENCRYPTION_KEY`, the encrypted Aadhaar numbers and blood groups in every dump stay unreadable for ever. The app reports a wrong key at start (IMPROVEMENTS O17).

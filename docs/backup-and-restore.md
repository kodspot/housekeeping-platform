# Database backup and restore

Written 2026-12-25. Plain steps for the owner. Commands run on the server, in `~/housekeeping-platform`.

## What exists

| Layer | What | Where | Kept |
|---|---|---|---|
| Disk snapshots | Whole server disk (GCP, production) | Google Cloud console | 2 to 3 days (owner's setting) |
| Database dumps | `pg_dump` of the whole database, every night at 02:45 India time | `~/backups/db-<UTC time>.dump` on the server | newest 14 |
| Pre-deploy dumps | The same dump, taken by every dev deploy just before its migrations; if it fails, the deploy stops and nothing is migrated | `~/backups/pre-deploy/db-<UTC time>.dump` | newest 5 (separate from the nightly 14) |
| Restore check | Every Sunday 03:15 India time the newest dump is restored into a scratch database and every table is compared with the live one | `~/backups/restore-check.log` | |
| Photos | Private bucket (Cloudflare R2 today) | the bucket | no second copy yet |

- **Installed on dev** by the dev deploy. **Production:** only after the owner's OK at a release; the same two lines go into production's deploy then.
- Every dev deploy prints `newest backup: …` in its log.
- A failed backup sends the app's usual alert (Telegram / webhook) when one is set in `.env`.

**Not covered yet:** the dumps live on the same server. If the server's disk is lost, they go with it (the disk snapshots cover that case). A copy in a second bucket needs the owner to create the bucket and a write-only key.

## Make a backup now (before anything risky)

    bash infrastructure/backup-db.sh

It prints `backup ok: <file>` or `backup FAILED: <reason>`.

## Check that a backup restores

    bash infrastructure/restore-db.sh check            # the newest dump
    bash infrastructure/restore-db.sh check <file>     # a given dump

The live database is never written. Each table is shown as `restored / live` rows. Rows saved after the dump make the live number higher; that is expected.

## Restore everything (disaster: wrong reset, bad migration, damaged database)

Every hospital loses the work done after the dump. Tell the hospitals first.

1. Make a dump of the current state anyway: `bash infrastructure/backup-db.sh`.
2. Stop the app, keep the database running: `docker compose stop api`.
3. Choose the dump: `ls -lt ~/backups/`.
4. Replace the database (`DB_USER` and `DB_NAME` are in `.env`):

       docker exec housekeeping-db dropdb -U <DB_USER> <DB_NAME>
       docker exec housekeeping-db createdb -U <DB_USER> <DB_NAME>
       docker exec -i housekeeping-db pg_restore -U <DB_USER> -d <DB_NAME> --no-owner --exit-on-error < ~/backups/<file>.dump

5. Start the app: `docker compose up -d api`. It applies any newer migration itself.
6. Check `https://<address>/api/health` says `ok`, then open the dashboard and one cleaning record with photos.

## Restore one hospital only

There is no script yet. Restore the dump into a scratch database (as the restore check does). Then copy that hospital's rows back table by table, in foreign-key order, filtered by `orgId`, after checking what changed since. This needs an engineer; never do it by hand under time pressure.

## Keys

`DATA_ENCRYPTION_KEY`, `JWT_SECRET` and `COOKIE_SECRET` must be kept in a password manager. Without `DATA_ENCRYPTION_KEY`, the encrypted Aadhaar numbers and blood groups in every dump stay unreadable for ever. The app reports a wrong key at start (IMPROVEMENTS O17).

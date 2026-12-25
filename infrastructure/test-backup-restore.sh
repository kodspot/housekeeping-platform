#!/usr/bin/env bash
# Tests infrastructure/backup-db.sh and infrastructure/restore-db.sh against a REAL PostgreSQL 15
# container (the image production runs). Local or CI machines only:
#   ALLOW_LOCAL_DOCKER_TEST=1 bash infrastructure/test-backup-restore.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1

[ "${ALLOW_LOCAL_DOCKER_TEST:-}" = 1 ] || { echo "Refusing to run: set ALLOW_LOCAL_DOCKER_TEST=1 (local/CI machines only)"; exit 2; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DB="hk-backup-test-$$"
WORK="$(mktemp -d)"
FAILS=0
cleanup() { docker rm -f "$DB" >/dev/null 2>&1; rm -rf "$WORK"; }
trap cleanup EXIT
check() { local d="$1"; shift; if "$@"; then echo "  ok   - $d"; else echo "  FAIL - $d"; FAILS=$((FAILS + 1)); fi; }

docker run -d --name "$DB" -e POSTGRES_USER=hk -e POSTGRES_PASSWORD=test-only -e POSTGRES_DB=hk postgres:15-alpine >/dev/null
for _ in $(seq 1 60); do docker exec "$DB" pg_isready -U hk -d hk >/dev/null 2>&1 && break; sleep 1; done
# The entrypoint restarts the server once after creating the database: wait for the real one.
sleep 3; for _ in $(seq 1 30); do docker exec "$DB" psql -U hk -d hk -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
docker exec -i "$DB" psql -U hk -d hk -v ON_ERROR_STOP=1 -q <<'SQL'
CREATE TABLE "Organization" (id text PRIMARY KEY, name text);
CREATE TABLE "Worker" (id serial PRIMARY KEY, "orgId" text REFERENCES "Organization"(id), name text);
CREATE TABLE "_prisma_migrations" (id text PRIMARY KEY);
CREATE TABLE "Empty" (id int);
INSERT INTO "Organization" VALUES ('a', 'Hospital A'), ('b', 'Hospital B');
INSERT INTO "Worker" ("orgId", name) SELECT CASE WHEN g % 2 = 0 THEN 'a' ELSE 'b' END, 'Worker ' || g FROM generate_series(1, 250) g;
INSERT INTO "_prisma_migrations" VALUES ('m1'), ('m2'), ('m3');
SQL
printf 'NODE_ENV=production\nDB_USER=hk\nDB_NAME=hk\nDB_PASSWORD=test-only\n' > "$WORK/.env"
export ENV_FILE="$WORK/.env" BACKUP_DIR="$WORK/backups" DB_CONTAINER="$DB" BACKUP_KEEP=3

echo "1. a backup is made, readable by its owner only, and can be read back"
bash "$ROOT/infrastructure/backup-db.sh" > "$WORK/out1" 2>&1; rc=$?
check "exit 0" [ "$rc" = 0 ]
check "says ok" grep -q '^backup ok: ' "$WORK/out1"
NEWEST="$(ls -1t "$BACKUP_DIR"/db-*.dump 2>/dev/null | head -n 1)"
check "the dump exists and is not empty" [ -s "$NEWEST" ]
check "only its owner can read it" [ "$(stat -c '%a' "$NEWEST")" = 600 ]
check "no half-written file left" bash -c "! ls '$BACKUP_DIR'/*.part >/dev/null 2>&1"

echo "2. a restore check restores it into a scratch database and finds every table"
bash "$ROOT/infrastructure/restore-db.sh" check > "$WORK/out2" 2>&1; rc=$?
check "exit 0" [ "$rc" = 0 ]
check "Worker rows all back" grep -q 'ok       Worker  250 / 250' "$WORK/out2"
check "says ok" grep -q '^restore check ok: 4 tables' "$WORK/out2"
check "the scratch database is gone afterwards" bash -c "! docker exec '$DB' psql -U hk -d hk -tA -c \"select 1 from pg_database where datname='restore_check'\" | grep -q 1"
check "the live database is untouched" [ "$(docker exec "$DB" psql -U hk -d hk -tA -c 'select count(*) from "Worker"')" = 250 ]

echo "3. only the newest dumps are kept"
for i in 1 2 3 4; do touch -d "$((i + 1)) days ago" "$BACKUP_DIR/db-old$i.dump"; done
sleep 1  # dump names carry the second: a second backup in the same second replaces the first, so case 1's dump would not be a separate file
bash "$ROOT/infrastructure/backup-db.sh" > "$WORK/out3" 2>&1
check "keeps 3" [ "$(ls -1 "$BACKUP_DIR"/db-*.dump | wc -l)" = 3 ]
check "the newest two real dumps are among them" [ "$(ls -1t "$BACKUP_DIR"/db-*.dump | head -n 2 | grep -c 'db-2')" = 2 ]

echo "4. a damaged dump fails the restore check"
head -c 2000 "$NEWEST" > "$WORK/damaged.dump"
bash "$ROOT/infrastructure/restore-db.sh" check "$WORK/damaged.dump" > "$WORK/out4" 2>&1; rc=$?
check "exit non-zero" [ "$rc" != 0 ]
check "says FAILED" grep -q 'restore check FAILED' "$WORK/out4"

echo "5. a backup that cannot reach the database fails and keeps nothing half-written"
before="$(ls -1 "$BACKUP_DIR" | wc -l)"
DB_CONTAINER="no-such-container-$$" bash "$ROOT/infrastructure/backup-db.sh" > "$WORK/out5" 2>&1; rc=$?
check "exit non-zero" [ "$rc" != 0 ]
check "says FAILED" grep -q '^backup FAILED: ' "$WORK/out5"
check "nothing added" [ "$(ls -1 "$BACKUP_DIR" | wc -l)" = "$before" ]

if [ "$FAILS" -gt 0 ]; then echo "$FAILS check(s) failed"; for f in "$WORK"/out*; do echo "--- $f"; cat "$f"; done; exit 1; fi
echo "all backup/restore checks passed"

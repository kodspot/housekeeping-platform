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

echo "6. off-site copy: encrypted, and proven by a restore while the live database keeps changing"
# A stand-in for `docker run <app image> node -e ...`: a folder is the bucket (the real script is tested
# in apps/api/test/backup-store.test.js). Every other docker command is real.
REAL_DOCKER="$(command -v docker)"; export REAL_DOCKER BUCKET="$WORK/bucket"; mkdir -p "$WORK/bin" "$BUCKET"
cat > "$WORK/bin/docker" <<'SHIM'
#!/usr/bin/env bash
if [ "$1" = run ]; then
  printf '%s\n' "$@" >> "$BUCKET.args"
  [ "$BACKUP_S3_SECRET" = bucket-secret ] && [ ! -f "$BUCKET.down" ] || exit 1
  a=("$@"); name="${a[-1]}"
  case "${a[-2]}" in
    put) mkdir -p "$BUCKET/$(dirname "$name")" && cat > "$BUCKET/$name" ;;
    get) cat "$BUCKET/$name" ;;
    newest) (cd "$BUCKET" && ls -1 "$name"/db-*.dump.gpg | sort | tail -n 1) ;;
  esac
  exit
fi
[ "$1 ${3:-}" = "exec pg_dump" ] && [ -n "${DURING_DUMP:-}" ] && "$REAL_DOCKER" exec "$DB_CONTAINER" psql -U hk -d hk -q -c "$DURING_DUMP"
exec "$REAL_DOCKER" "$@"
SHIM
chmod +x "$WORK/bin/docker"
docker exec -i "$DB" psql -U hk -d hk -q -c 'CREATE TABLE "Kinds" (f float8, t timestamptz, d date, j jsonb, b bytea, a text[], n text)' \
  -c "INSERT INTO \"Kinds\" SELECT g / 3.0, now(), '2027-01-01', '{\"a\": [1, null]}', 'x', ARRAY['a', NULL, 'b,c'], NULL FROM generate_series(1, 20) g"
printf 'BACKUP_S3_BUCKET=b\nBACKUP_S3_KEY_ID=k\nBACKUP_S3_SECRET=bucket-secret\nBACKUP_PASSWORD=long-Test_password.1\nBACKUP_PREFIX=dev\n' >> "$WORK/.env"
run() { PATH="$WORK/bin:$PATH" bash "$ROOT/infrastructure/$1" "${@:2}"; }
DURING_DUMP="INSERT INTO \"Worker\" (\"orgId\", name) VALUES ('a', 'Saved during the dump')" run backup-db.sh > "$WORK/out6" 2>&1; rc=$?
check "exit 0" [ "$rc" = 0 ]
check "says the off-site copy is stored" grep -q 'off-site copy: yes' "$WORK/out6"
OFF="$(ls -1 "$BUCKET"/dev/db-*.dump.gpg 2>/dev/null | tail -n 1)"
check "a dump and its manifest are in the bucket" [ -s "$OFF" -a -s "${OFF%.dump.gpg}.manifest.gpg" ]
check "the copy is encrypted" bash -c "! head -c 5 '$OFF' | grep -q PGDMP && ! grep -aq 'Hospital A' '$OFF'"
check "neither the password nor a key is on a command line" bash -c "! grep -q -e long-Test -e bucket-secret '$BUCKET.args'"
check "nothing half-written is left" bash -c "! ls '$BACKUP_DIR' | grep -q part"
run restore-db.sh check-offsite > "$WORK/out6b" 2>&1; rc=$?
check "the check says same, 5 tables" grep -q '^off-site restore check ok: same, 5 tables' "$WORK/out6b"
check "exit 0" [ "$rc" = 0 ]
check "a row saved during the dump is in the live database only" [ "$(docker exec "$DB" psql -U hk -d hk -tA -c 'select count(*) from "Worker"')" = 251 ]
check "no scratch database and no decrypted file is left" bash -c "! docker exec '$DB' psql -U hk -d hk -tA -c 'select datname from pg_database' | grep -q restore_check && ! ls -d '$BACKUP_DIR'/offsite.*/ 2>/dev/null"

echo "7. a copy that differs is found; the output names no table"
G=(gpg --batch --yes --quiet --pinentry-mode loopback --passphrase long-Test_password.1)
M="${OFF%.dump.gpg}.manifest.gpg"; cp "$M" "$WORK/manifest.good"
"${G[@]}" -d "$M" | sed -E '/^Worker/s/[0-9]$/x/' > "$WORK/manifest"; "${G[@]}" --symmetric --cipher-algo AES256 -o "$M" "$WORK/manifest"
run restore-db.sh check-offsite > "$WORK/out7" 2>&1; rc=$?
check "exit non-zero" [ "$rc" != 0 ]
check "says NOT the same" grep -q 'NOT the same' "$WORK/out7"
check "the table is named only in the details file" bash -c "! grep -q Worker '$WORK/out7' && grep -q Worker '$BACKUP_DIR/offsite-check.txt'"
check "only its owner can read the details" [ "$(stat -c '%a' "$BACKUP_DIR/offsite-check.txt")" = 600 ]
cp "$WORK/manifest.good" "$M"
sed -i 's/^BACKUP_PASSWORD=.*/BACKUP_PASSWORD=another/' "$WORK/.env"
run restore-db.sh check-offsite > "$WORK/out7b" 2>&1; rc=$?
check "a wrong password fails" [ "$rc" != 0 ]

echo "8. the bucket cannot be reached: a failed backup, the local dump stays; off for the pre-deploy dump"
touch "$BUCKET.down"; sleep 1; rm -f "$BACKUP_DIR"/db-*.dump
run backup-db.sh > "$WORK/out8" 2>&1; rc=$?
check "exit non-zero" [ "$rc" != 0 ]
check "says FAILED" grep -q '^backup FAILED: the off-site copy' "$WORK/out8"
check "the dump on the server stays" [ "$(ls -1 "$BACKUP_DIR"/db-*.dump | wc -l)" = 1 ]
BACKUP_OFFSITE=off run backup-db.sh > "$WORK/out8b" 2>&1; rc=$?
check "BACKUP_OFFSITE=off needs no bucket" [ "$rc" = 0 ]

echo "9. an off-site setting is missing: a failed backup, but the local dump is still made"
rm -f "$BUCKET.down" "$BACKUP_DIR"/db-*.dump; sed -i 's/^BACKUP_PASSWORD=.*/BACKUP_PASSWORD=/' "$WORK/.env"
run backup-db.sh > "$WORK/out9" 2>&1; rc=$?
check "exit non-zero" [ "$rc" != 0 ]
check "names the missing setting" grep -q '^backup FAILED: BACKUP_PASSWORD' "$WORK/out9"
check "the local dump is there" [ "$(ls -1 "$BACKUP_DIR"/db-*.dump 2>/dev/null | wc -l)" = 1 ]

if [ "$FAILS" -gt 0 ]; then echo "$FAILS check(s) failed"; for f in "$WORK"/out*; do echo "--- $f"; cat "$f"; done; exit 1; fi
echo "all backup/restore checks passed"

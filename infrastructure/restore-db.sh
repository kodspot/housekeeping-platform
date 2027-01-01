#!/usr/bin/env bash
# Restore check (master audit M1: a backup is proven only by a restore). Restores a dump into a
# scratch database next to the live one, compares every table with the live database, then drops
# the scratch database. It never writes to the live database.
#   bash infrastructure/restore-db.sh check [dump]    (default: the newest dump in $BACKUP_DIR)
#   bash infrastructure/restore-db.sh check-offsite   the newest off-site copy: downloaded, decrypted,
#     restored, and every table compared with the manifest made in the dump's own snapshot. Prints only
#     "same" or "NOT the same" and the number of tables; details in $BACKUP_DIR/offsite-check.txt.
# Fails when the dump does not restore, a table is missing, or a table that has rows comes back
# empty. Rows written after the dump make the live count higher; that is expected and shown.
# A real restore after a disaster is a manual procedure: docs/backup-and-restore.md.
# Optional settings: as infrastructure/backup-db.sh (BACKUP_DIR, DB_CONTAINER, ENV_FILE).
set -uo pipefail
export MSYS_NO_PATHCONV=1

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
DIR="${BACKUP_DIR:-$HOME/backups}"
CONTAINER="${DB_CONTAINER:-housekeeping-db}"
SCRATCH="restore_check"

setting() { [ -f "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2-; }
fail() { echo "restore check FAILED: $1"; docker exec "$CONTAINER" dropdb -U "$DB_USER" --if-exists "$SCRATCH" >/dev/null 2>&1; exit 1; }

case "${1:-}" in
  check) ;;
  check-offsite) SCRATCH="restore_check_offsite" ;;
  *) echo "usage: bash infrastructure/restore-db.sh check [dump] | check-offsite"; exit 2 ;;
esac
DB_USER="$(setting DB_USER)"
DB_NAME="$(setting DB_NAME)"
[ -n "$DB_USER" ] && [ -n "$DB_NAME" ] || { echo "restore check FAILED: DB_USER / DB_NAME not found in $ENV_FILE"; exit 1; }

if [ "$1" = check-offsite ]; then
  umask 077
  mkdir -p "$DIR" && TMP="$(mktemp -d "$DIR/offsite.XXXXXX")" || fail "no room for the off-site copy"
  trap 'rm -rf "$TMP"' EXIT
  DETAILS="$DIR/offsite-check.txt"
  exec 2> "$DETAILS" # errors can quote rows
  store() {
    BACKUP_S3_BUCKET="$(setting BACKUP_S3_BUCKET)" BACKUP_S3_KEY_ID="$(setting BACKUP_S3_KEY_ID)" BACKUP_S3_SECRET="$(setting BACKUP_S3_SECRET)" \
      docker run --rm -i --network host --memory 300m -e BACKUP_S3_BUCKET -e BACKUP_S3_KEY_ID -e BACKUP_S3_SECRET "${API_IMAGE:-housekeeping-platform-api:latest}" \
      node -e "$(cat "$ROOT/apps/api/scripts/backup-store.js")" "$@" </dev/null
  }
  KEY="$(store newest "$(setting BACKUP_PREFIX)")" && [ -n "$KEY" ] || fail "no off-site copy could be found"
  for kind in dump manifest; do
    store get "${KEY%.dump.gpg}.$kind.gpg" > "$TMP/$kind.gpg" || fail "the off-site $kind could not be downloaded"
    gpg --batch --yes --quiet --pinentry-mode loopback --no-symkey-cache --passphrase-fd 3 -o "$TMP/$kind" -d "$TMP/$kind.gpg" \
      3< <(printf '%s' "$(setting BACKUP_PASSWORD)") || fail "the off-site $kind could not be decrypted"
  done
  docker exec "$CONTAINER" dropdb -U "$DB_USER" --if-exists "$SCRATCH" && docker exec "$CONTAINER" createdb -U "$DB_USER" "$SCRATCH" || fail "cannot create the scratch database"
  docker exec -i "$CONTAINER" pg_restore -U "$DB_USER" -d "$SCRATCH" --no-owner --exit-on-error < "$TMP/dump" || fail "the off-site dump does not restore"
  docker exec -i "$CONTAINER" psql -U "$DB_USER" -d "$SCRATCH" -v ON_ERROR_STOP=1 -qtA < "$ROOT/infrastructure/db-fingerprint.sql" > "$TMP/restored" || fail "the restored tables could not be read"
  diff "$TMP/manifest" "$TMP/restored" >&2 || fail "the off-site copy is NOT the same as the database it was made from"
  docker exec "$CONTAINER" dropdb -U "$DB_USER" --if-exists "$SCRATCH" >/dev/null
  echo "off-site restore check ok: same, $(wc -l < "$TMP/manifest") tables ($(basename "$KEY"))"
  exit 0
fi

DUMP="${2:-$(ls -1t "$DIR"/db-*.dump 2>/dev/null | head -n 1)}"
[ -n "$DUMP" ] && [ -f "$DUMP" ] || fail "no dump found in $DIR"

q() { docker exec -i "$CONTAINER" psql -U "$DB_USER" -v ON_ERROR_STOP=1 -qtA "$@"; }
docker exec "$CONTAINER" dropdb -U "$DB_USER" --if-exists "$SCRATCH" || fail "cannot remove an old scratch database"
docker exec "$CONTAINER" createdb -U "$DB_USER" "$SCRATCH" || fail "cannot create the scratch database"
docker exec -i "$CONTAINER" pg_restore -U "$DB_USER" -d "$SCRATCH" --no-owner --exit-on-error < "$DUMP" || fail "pg_restore of $(basename "$DUMP") failed"

TABLES="$(q -d "$DB_NAME" -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")" || fail "cannot list the live tables"
problems=0
echo "restore check of $(basename "$DUMP") (restored / live rows):"
for t in $TABLES; do
  live="$(q -d "$DB_NAME" -c "SELECT count(*) FROM public.\"$t\"")"
  restored="$(q -d "$SCRATCH" -c "SELECT count(*) FROM public.\"$t\"" 2>/dev/null)" || restored=""
  if [ -z "$restored" ]; then echo "  MISSING  $t"; problems=$((problems + 1)); continue; fi
  if [ "$live" -gt 0 ] && [ "$restored" -eq 0 ]; then echo "  EMPTY    $t  0 / $live"; problems=$((problems + 1)); continue; fi
  echo "  ok       $t  $restored / $live"
done
docker exec "$CONTAINER" dropdb -U "$DB_USER" --if-exists "$SCRATCH" >/dev/null 2>&1
[ "$problems" -eq 0 ] || { echo "restore check FAILED: $problems table(s) not restored"; exit 1; }
echo "restore check ok: $(echo "$TABLES" | wc -w) tables"

#!/usr/bin/env bash
# Restore check (master audit M1: a backup is proven only by a restore). Restores a dump into a
# scratch database next to the live one, compares every table with the live database, then drops
# the scratch database. It never writes to the live database.
#   bash infrastructure/restore-db.sh check [dump]    (default: the newest dump in $BACKUP_DIR)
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

[ "${1:-}" = check ] || { echo "usage: bash infrastructure/restore-db.sh check [dump]"; exit 2; }
DB_USER="$(setting DB_USER)"
DB_NAME="$(setting DB_NAME)"
[ -n "$DB_USER" ] && [ -n "$DB_NAME" ] || { echo "restore check FAILED: DB_USER / DB_NAME not found in $ENV_FILE"; exit 1; }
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

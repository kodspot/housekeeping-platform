#!/usr/bin/env bash
# Nightly database dump on the server (master audit M1: no backup the owner controls).
# Cron runs it from the repo checkout:   bash infrastructure/backup-db.sh
# Writes $BACKUP_DIR/db-<UTC time>.dump (pg_dump custom format, readable by this user only),
# checks that the dump can be read back, and keeps the newest $BACKUP_KEEP dumps.
# On failure it exits non-zero and, when an alert channel is set in .env, sends one alert.
# It never prints a secret. Optional settings: BACKUP_DIR (default ~/backups), BACKUP_KEEP (14),
# DB_CONTAINER (housekeeping-db), ENV_FILE (the checkout's .env, which holds DB_USER and DB_NAME).
# Restoring: infrastructure/restore-db.sh and docs/backup-and-restore.md.
set -uo pipefail
export MSYS_NO_PATHCONV=1

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
DIR="${BACKUP_DIR:-$HOME/backups}"
KEEP="${BACKUP_KEEP:-14}"
CONTAINER="${DB_CONTAINER:-housekeeping-db}"

setting() { [ -f "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2-; }

alert() { # one line to the app's own alert channel, if one is set (values are never printed)
  local text="Database backup FAILED on $(hostname): $1"
  local hook; hook="$(setting ALERT_WEBHOOK_URL)"
  local bot; bot="$(setting ALERT_TELEGRAM_BOT_TOKEN)"
  local chat; chat="$(setting ALERT_TELEGRAM_CHAT_ID)"
  if [ -n "$bot" ] && [ -n "$chat" ]; then
    curl -fsS -m 15 -o /dev/null "https://api.telegram.org/bot${bot}/sendMessage" --data-urlencode "chat_id=${chat}" --data-urlencode "text=${text}" || true
  fi
  if [ -n "$hook" ]; then
    curl -fsS -m 15 -o /dev/null -H 'Content-Type: application/json' -d "{\"text\":\"${text}\"}" "$hook" || true
  fi
}
fail() { echo "backup FAILED: $1"; alert "$1"; exit 1; }

DB_USER="$(setting DB_USER)"
DB_NAME="$(setting DB_NAME)"
[ -n "$DB_USER" ] && [ -n "$DB_NAME" ] || fail "DB_USER / DB_NAME not found in $ENV_FILE"

umask 077
mkdir -p "$DIR" || fail "cannot create $DIR"
OUT="$DIR/db-$(date -u +%Y%m%dT%H%M%SZ).dump"
if ! docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc > "$OUT.part"; then
  rm -f "$OUT.part"; fail "pg_dump did not finish"
fi
# A dump that pg_restore cannot read is no backup: check before keeping it.
if ! docker exec -i "$CONTAINER" pg_restore --list < "$OUT.part" > /dev/null; then
  rm -f "$OUT.part"; fail "the dump cannot be read back"
fi
mv "$OUT.part" "$OUT" || fail "cannot keep the dump"

# Keep the newest $KEEP dumps.
ls -1t "$DIR"/db-*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do rm -f "$old"; done
echo "backup ok: $OUT ($(du -h "$OUT" | cut -f1)); dumps kept: $(ls -1 "$DIR"/db-*.dump | wc -l)"

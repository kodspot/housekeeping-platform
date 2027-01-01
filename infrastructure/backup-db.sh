#!/usr/bin/env bash
# Hourly database dump on the server (master audit M1: no backup the owner controls).
# Cron runs it from the repo checkout:   bash infrastructure/backup-db.sh
# Writes $BACKUP_DIR/db-<UTC time>.dump (pg_dump custom format, readable by this user only),
# checks that the dump can be read back, and keeps the newest $BACKUP_KEEP dumps.
# On failure it exits non-zero and, when an alert channel is set in .env, sends one alert.
# It never prints a secret. Optional settings: BACKUP_DIR (default ~/backups), BACKUP_KEEP (48),
# DB_CONTAINER (housekeeping-db), ENV_FILE (the checkout's .env, which holds DB_USER and DB_NAME).
# Off-site copy: when .env holds BACKUP_S3_BUCKET, BACKUP_S3_KEY_ID, BACKUP_S3_SECRET, BACKUP_PASSWORD
# and BACKUP_PREFIX, the dump is also encrypted (gpg, AES256) and stored as
# <prefix>/db-<UTC time>.dump.gpg, next to a .manifest.gpg: each table's rows and fingerprint, read in
# the dump's own snapshot, so restore-db.sh check-offsite can prove the copy while the app keeps working.
# A failed upload is a failed backup (the local dump stays). BACKUP_OFFSITE=off: local dump only.
# Restoring: infrastructure/restore-db.sh and docs/backup-and-restore.md.
set -uo pipefail
export MSYS_NO_PATHCONV=1

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
DIR="${BACKUP_DIR:-$HOME/backups}"
KEEP="${BACKUP_KEEP:-48}"
CONTAINER="${DB_CONTAINER:-housekeeping-db}"
API_IMAGE="${API_IMAGE:-housekeeping-platform-api:latest}" # has the AWS library; works also while the app is stopped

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

OFFSITE=''; PROBLEM='' # a problem with the off-site copy is reported after the local dump is made
if [ "${BACKUP_OFFSITE:-}" != off ] && [ -n "$(setting BACKUP_S3_BUCKET)" ]; then
  for v in BACKUP_S3_KEY_ID BACKUP_S3_SECRET BACKUP_PASSWORD BACKUP_PREFIX; do [ -n "$(setting $v)" ] || PROBLEM="$v not found in $ENV_FILE"; done
  command -v gpg >/dev/null || PROBLEM="gpg is not installed"
  [ -n "$PROBLEM" ] || OFFSITE=1
fi

umask 077
mkdir -p "$DIR" || fail "cannot create $DIR"
NAME="db-$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$DIR/$NAME.dump"

# The dump and, for the off-site copy, its manifest: both from one snapshot of the live database.
dump() {
  if [ -z "$OFFSITE" ]; then docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc > "$OUT.part"; return; fi
  local snapshot pid
  coproc SNAP { docker exec -i "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -qtA; }
  pid=$SNAP_PID
  exec 3<&"${SNAP[0]}" 4>&"${SNAP[1]}" && eval "exec ${SNAP[0]}<&- ${SNAP[1]}>&-"
  echo 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();' >&4
  if IFS= read -r -t 60 snapshot <&3 && [ -n "$snapshot" ] \
    && docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc --snapshot="$snapshot" > "$OUT.part" 3<&- 4>&-; then
    { cat "$ROOT/infrastructure/db-fingerprint.sql"; echo 'COMMIT;'; } >&4
    exec 4>&-
    cat <&3 > "$OUT.manifest.part"; exec 3<&-
    wait "$pid" && [ -s "$OUT.manifest.part" ]
  else
    exec 4>&- 3<&-; wait "$pid"; return 1
  fi
}
trap 'rm -f "$OUT.part" "$OUT.manifest.part" "$OUT.gpg.part"' EXIT
if ! dump; then
  rm -f "$OUT.part"; fail "pg_dump did not finish"
fi
# A dump that pg_restore cannot read is no backup: check before keeping it.
if ! docker exec -i "$CONTAINER" pg_restore --list < "$OUT.part" > /dev/null; then
  rm -f "$OUT.part"; fail "the dump cannot be read back"
fi
mv "$OUT.part" "$OUT" || fail "cannot keep the dump"

# Keep the newest $KEEP dumps.
ls -1t "$DIR"/db-*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do rm -f "$old"; done

offsite() { # file, name in the bucket. Password and keys never appear on a command line.
  gpg --batch --yes --quiet --pinentry-mode loopback --no-symkey-cache --symmetric --cipher-algo AES256 --passphrase-fd 3 \
    -o "$OUT.gpg.part" "$1" 3< <(printf '%s' "$(setting BACKUP_PASSWORD)") || fail "the dump could not be encrypted"
  BACKUP_S3_BUCKET="$(setting BACKUP_S3_BUCKET)" BACKUP_S3_KEY_ID="$(setting BACKUP_S3_KEY_ID)" BACKUP_S3_SECRET="$(setting BACKUP_S3_SECRET)" \
    docker run --rm -i --network host --memory 300m -e BACKUP_S3_BUCKET -e BACKUP_S3_KEY_ID -e BACKUP_S3_SECRET "$API_IMAGE" \
    node -e "$(cat "$ROOT/apps/api/scripts/backup-store.js")" put "$2" < "$OUT.gpg.part" || fail "the off-site copy was not stored (the dump on this server is fine)"
}
[ -z "$PROBLEM" ] || fail "$PROBLEM: no off-site copy (the dump on this server is fine)"
if [ -n "$OFFSITE" ]; then
  # The manifest first: every dump in the bucket then has one.
  PREFIX="$(setting BACKUP_PREFIX)"
  offsite "$OUT.manifest.part" "$PREFIX/$NAME.manifest.gpg"
  offsite "$OUT" "$PREFIX/$NAME.dump.gpg"
fi
echo "backup ok: $(basename "$OUT") ($(du -h "$OUT" | cut -f1)); dumps kept: $(ls -1 "$DIR"/db-*.dump | wc -l); off-site copy: $([ -n "$OFFSITE" ] && echo yes || echo off)"

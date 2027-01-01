#!/usr/bin/env bash
# Runs on the server, started by .github/workflows/photo-store.yml (through run-photo-store.sh),
# which gives every value in the environment. Nothing secret is printed.
#   ACTION=copy          copies the photos DIRECTION says, only the missing ones; never overwrites or deletes
#   ACTION=verify        compares every photo in both stores, and looks up every photo the database names
#   ACTION=switch        writes the photo settings into .env and recreates only the app container with the
#                        image it runs now; if the app is not ready, the settings before come back
#   ACTION=backup-check  makes a backup now, then restores the newest off-site copy and compares it
#   DIRECTION=cloudflare-to-aws (default) | aws-to-cloudflare
# copy, verify and the store test run in their own container (same image, own memory limit), so they
# cannot take memory from the running app.
set -uo pipefail
trap '' PIPE HUP # a lost connection must not stop a switch half way

KIT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${APP_DIR:-$HOME/housekeeping-platform}" || exit 1
SETTINGS=(S3_ENDPOINT S3_REGION R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET_NAME
  PHOTOS2_ENDPOINT PHOTOS2_REGION PHOTOS2_BUCKET PHOTOS2_KEY_ID PHOTOS2_SECRET)
# Docker Compose prefers exported values to .env: kept unexported, or putting .env back would change nothing.
export -n "${SETTINGS[@]}"
DETAILS="$HOME/photo-store-details.txt"
IMAGE=housekeeping-platform-api
umask 077

fail() { echo "PHOTO_STORE=failed: $1"; exit 1; }
ready() { for _ in $(seq 1 45); do docker compose exec -T api wget -qO- http://127.0.0.1:3000/health </dev/null 2>/dev/null | grep -q '"status":"ok"' && return 0; sleep 2; done; return 1; }
start() { docker compose up -d --no-build --no-deps --force-recreate api </dev/null; }
app_knows() { docker compose exec -T api grep -q "$1" src/lib/r2.js </dev/null; }
photos() { # copy-photos.js with the given settings; names of photos go to the details file only
  local v pass=(); for v in "${SETTINGS[@]}" COPY_TO_KEY_ID COPY_TO_SECRET; do pass+=(-e "$v"); done
  (
    export "${SETTINGS[@]}" COPY_TO_KEY_ID COPY_TO_SECRET
    docker compose run --rm --no-deps -T "${pass[@]}" api node --max-old-space-size=160 - "$@" \
      < "$KIT/apps/api/scripts/copy-photos.js" 2> "$DETAILS"
  )
}

COPY_TO_KEY_ID=''; COPY_TO_SECRET=''
case "${SERVER:-}" in
  dev) export COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml ;;
  production) ;;
  *) fail "unknown server" ;;
esac
[ ! -e "$PWD-RETIRED" ] || fail "this server is retired: KodSpot is moving, or runs on another server now; nothing was changed"
[ -f .env ] || fail "no .env on this server: deploy first"
if [ -n "${S3_ENDPOINT:-}" ]; then MAIN=aws; else MAIN=cloudflare; fi

case "${ACTION:-}" in
  copy|verify)
    [ -n "${PHOTOS2_BUCKET:-}" ] || fail "only one photo store is set"
    case "${DIRECTION:-cloudflare-to-aws}" in
      cloudflare-to-aws) TO=aws ;;
      aws-to-cloudflare) TO=cloudflare; COPY_TO_KEY_ID="${CLOUDFLARE_WRITE_KEY_ID:-}"; COPY_TO_SECRET="${CLOUDFLARE_WRITE_SECRET:-}" ;;
      *) fail "unknown direction" ;;
    esac
    if [ "$TO" = "$MAIN" ]; then ends=(--from second --to main); else ends=(--from main --to second); fi
    echo "$ACTION: ${DIRECTION:-cloudflare-to-aws}"
    photos "$ACTION" "${ends[@]}" || fail "$ACTION found a problem (details on the server: ~/photo-store-details.txt)"
    ;;
  switch)
    for v in R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET_NAME; do [ -n "${!v:-}" ] || fail "$v is empty; nothing was changed"; done
    [ "$MAIN" = cloudflare ] || app_knows S3_ENDPOINT || fail "the running version cannot use AWS; nothing was changed"
    [ -z "${PHOTOS2_BUCKET:-}" ] || app_knows PHOTOS2_ || echo "NOTE: the running version does not read the second store: photos not copied yet will look missing"
    running="$(docker inspect --format '{{.Image}}' housekeeping-api 2>/dev/null)" || fail "the app container was not found; nothing was changed"
    echo "testing the stores with the new settings..."
    photos check || fail "the store test failed; nothing was changed (details on the server: ~/photo-store-details.txt)"
    docker tag "$running" "$IMAGE:latest" || fail "the running version could not be kept; nothing was changed"
    cp .env .env.before-switch || fail "cannot keep the settings before; nothing was changed"
    {
      grep -vE "^($(IFS='|'; echo "${SETTINGS[*]}"))=" .env.before-switch
      for v in "${SETTINGS[@]}"; do printf '%s=%s\n' "$v" "${!v:-}"; done
    } > .env.new && mv .env.new .env || fail "cannot write the settings; the app was not touched"
    if ! { start && ready; }; then
      echo "the app is not ready with the new settings: the settings before come back"
      mv .env.before-switch .env
      if start && ready; then echo "the app runs again with the settings before"; else echo "THE APP IS DOWN"; fi
      fail "the switch was undone"
    fi
    rm -f .env.before-switch
    echo "main photo store now: $MAIN; second store: $([ -n "${PHOTOS2_BUCKET:-}" ] && echo on || echo off)"
    ;;
  backup-check)
    export ENV_FILE="$PWD/.env"
    bash "$KIT/infrastructure/backup-db.sh" 2> "$DETAILS" || fail "the backup failed"
    bash "$KIT/infrastructure/restore-db.sh" check-offsite || fail "the off-site copy is not the same"
    ;;
  *) fail "unknown action" ;;
esac
echo "PHOTO_STORE=done"

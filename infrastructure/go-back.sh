#!/usr/bin/env bash
# The fast way back after a release: starts the version that ran before the last deploy again (its
# image is kept on the server as :previous). About half a minute; nothing is built, the database is
# not touched (its changes only add, and the version before runs on them: e2e/upgrade-rehearsal.js).
# Run by the "Go back" workflow (GitHub, Actions), or on the server:
#   cd ~/housekeeping-platform && bash infrastructure/go-back.sh
# To go forward again: run the "Deploy to Production" workflow.
# It works until the next deploy (that one replaces :previous).
set -uo pipefail
cd "${APP_DIR:-$HOME/housekeeping-platform}" || exit 1
IMAGE=housekeeping-platform-api
fail() { echo "GO_BACK=failed: $1"; exit 1; }
ready() { for _ in $(seq 1 30); do docker compose exec -T api wget -qO- http://127.0.0.1:3000/health </dev/null 2>/dev/null | grep -q '"status":"ok"' && return 0; sleep 2; done; return 1; }
start() { docker compose up -d --no-build --no-deps --force-recreate api </dev/null; }

now="$(docker inspect --format '{{.Image}}' housekeeping-api 2>/dev/null)" || fail "the app container was not found"
before="$(docker image inspect --format '{{.Id}}' "$IMAGE:previous" 2>/dev/null)" || fail "no version before this one is kept on the server"
[ "$now" != "$before" ] || fail "the version before is already running"
# The version of October 2026 deletes photos older than 30 days half a minute after it starts.
# Within the first weeks nothing older exists that it had not deleted already; later it would.
age=$(( ( $(date +%s) - $(date -d "$(docker image inspect --format '{{.Created}}' "$now")" +%s) ) / 86400 ))
[ "$age" -le 25 ] || [ "${FORCE:-0}" = 1 ] || fail "the running version is $age days old: the one before could delete older photos. Ask first."

docker tag "$now" "$IMAGE:newer"
docker tag "$IMAGE:previous" "$IMAGE:latest"
if ! { start && ready; }; then
  echo "the version before did not start: the newer one is started again"
  docker tag "$IMAGE:newer" "$IMAGE:latest"
  start && ready || echo "THE APP IS DOWN: look at 'docker compose logs api'"
  fail "the version before did not start"
fi
# The version before counts sign-ins by address only (10 in 15 minutes): it needs its own web-server
# setting, or a hospital's Wi-Fi would share one allowance.
if grep -q '{remote_host}' infrastructure/Caddyfile; then
  sed -i 's/{remote_host}/{remote}/g' infrastructure/Caddyfile
  docker compose up -d --no-deps --force-recreate caddy </dev/null || echo "WARNING: the web server was not restarted"
fi
echo "GO_BACK=done"

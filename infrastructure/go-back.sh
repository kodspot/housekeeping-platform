#!/usr/bin/env bash
# The fast way back after a release: starts the version that ran before the last deploy again (its
# image is kept on the server as :previous). About half a minute; the database is
# not touched (its changes only add, and the version before runs on them: e2e/upgrade-rehearsal.js).
# Run by the "Go back" workflow (GitHub, Actions), or on the server:
#   cd ~/housekeeping-platform && bash infrastructure/go-back.sh
# To go forward again: run the "Deploy to Production" workflow.
# It works until the next deploy (that one replaces :previous).
set -uo pipefail
cd "${APP_DIR:-$HOME/housekeeping-platform}" || exit 1
IMAGE=housekeeping-platform-api
fail() { echo "GO_BACK=failed: $1"; exit 1; }
[ ! -e "$PWD-RETIRED" ] || fail "KodSpot is moving, or runs on another server now; nothing was changed"
ready() { for _ in $(seq 1 30); do docker compose exec -T api wget -qO- http://127.0.0.1:3000/health </dev/null 2>/dev/null | grep -q '"status":"ok"' && return 0; sleep 2; done; return 1; }
start() { docker compose up -d --no-build --no-deps --force-recreate api </dev/null; }

now="$(docker inspect --format '{{.Image}}' housekeeping-api 2>/dev/null)" || fail "the app container was not found"
before="$(docker image inspect --format '{{.Id}}' "$IMAGE:previous" 2>/dev/null)" || fail "no version before this one is kept on the server"
[ "$now" != "$before" ] || fail "the version before is already running"
[ "$(docker inspect --format '{{index .Config.Labels "gone-back"}}' housekeeping-api)" != 1 ] || fail "the version before is already running"

# Can the version before show the photos where they are now? (Photos moved stores in January 2027.)
setting() { [ -f .env ] && grep -E "^$1=" .env | tail -n 1 | cut -d= -f2-; }
knows() { docker run --rm --entrypoint grep "$IMAGE:previous" -q "$1" src/lib/r2.js </dev/null 2>/dev/null; }
if [ -n "$(setting S3_ENDPOINT)" ]; then
  knows S3_ENDPOINT || fail "photos are on AWS and the version before can only use Cloudflare: no photo would open. Nothing was changed. Put photos back on Cloudflare first (photo-store workflow: copy aws-to-cloudflare, then switch)"
  knows PHOTOS2_ || echo "NOTE: the version before does not read the second store: a photo not copied to AWS yet will look missing"
elif [ -n "$(setting PHOTOS2_BUCKET)" ] && ! knows PHOTOS2_; then
  [ "${MISSING_PHOTOS:-}" = continue ] || fail "the version before does not read the second photo store (AWS): photos taken while AWS was the main store would look missing. Nothing was changed. If there are none, or they were copied back, start again with CONTINUE in the second box"
  echo "NOTE: photos that are only on AWS will look missing (you chose to continue)"
fi

docker tag "$now" "$IMAGE:newer"
# The version of October 2026 deletes photos older than 30 days (and blanks old guest details) half a
# minute after it starts, also the ones the newer version had kept. The same version is started with
# these four jobs switched off; nothing else in it changes.
docker build -q -t "$IMAGE:latest" - >/dev/null <<'DOCKERFILE' || { docker tag "$IMAGE:newer" "$IMAGE:latest"; fail "the version before could not be prepared; nothing was changed"; }
FROM housekeeping-platform-api:previous
LABEL gone-back=1
RUN f=src/services/cleanup.js; jobs='(cleanupExpiredImages|cleanupAttendancePhotos|cleanupTicketImages|anonymizeGuestData)[(]logger[)][.]catch'; \
  [ ! -f $f ] || { sed -i -E "s/^( +)$jobs/\1Promise.resolve().catch/" $f && ! grep -qE "^ +$jobs" $f; }
DOCKERFILE
if ! { start && ready; }; then
  echo "the version before did not start: the newer one is started again"
  docker tag "$IMAGE:newer" "$IMAGE:latest"
  start && ready || echo "THE APP IS DOWN: look at 'docker compose logs api'"
  fail "the version before did not start"
fi
# The version of October 2026 (no services/settings.js) counts sign-ins by address only (10 in 15 minutes):
# it needs its own web-server setting, or a hospital's Wi-Fi would share one allowance. Every later
# version works with the present one: it stays.
if ! docker run --rm --entrypoint test "$IMAGE:latest" -f src/services/settings.js </dev/null && grep -q '{remote_host}' infrastructure/Caddyfile; then
  sed -i 's/{remote_host}/{remote}/g' infrastructure/Caddyfile
  docker compose up -d --no-deps --force-recreate caddy </dev/null || echo "WARNING: the web server was not restarted"
fi
echo "GO_BACK=done"

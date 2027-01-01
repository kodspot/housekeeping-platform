#!/usr/bin/env bash
# infrastructure/go-back.sh against real Docker with tiny stand-in images. Local or CI only:
#   ALLOW_LOCAL_DOCKER_TEST=1 bash infrastructure/test-go-back-docker.sh
set -uo pipefail
[ "${ALLOW_LOCAL_DOCKER_TEST:-}" = 1 ] || { echo "Refusing to run: set ALLOW_LOCAL_DOCKER_TEST=1"; exit 2; }
docker ps -a --format '{{.Names}}' | grep -qE '^housekeeping-(api|caddy)$' && { echo "Refusing to run: real containers exist"; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; W="$(mktemp -d)"; FAILS=0; I=housekeeping-platform-api
trap 'cd "$W" && docker compose down >/dev/null 2>&1; docker image rm -f $I:latest $I:previous $I:newer >/dev/null 2>&1; cd /; rm -rf "$W"' EXIT
check() { local d="$1"; shift; if "$@"; then echo "  ok   - $d"; else echo "  FAIL - $d"; FAILS=$((FAILS + 1)); fi; }
mkdir -p "$W/infrastructure" "$W/api"; echo 'header_up X-Real-IP {remote_host}' > "$W/infrastructure/Caddyfile"
cat > "$W/docker-compose.yml" <<'Y'
services:
  api:
    build: ./api
    image: housekeeping-platform-api
    container_name: housekeeping-api
  caddy:
    image: alpine:3.20
    container_name: housekeeping-caddy
    command: ["sleep", "infinity"]
Y
# As the older version starts its jobs (services/cleanup.js).
for j in cleanupExpiredImages cleanupAttendancePhotos cleanupTicketImages anonymizeGuestData autoCloseIdleSessions; do echo "    $j(logger).catch(err => {"; done > "$W/api/cleanup.js"
image() { # version good|broken
  if [ "$2" = good ]; then printf 'FROM alpine:3.20\nWORKDIR /app\nCOPY cleanup.js src/services/cleanup.js\nRUN apk add --no-cache busybox-extras >/dev/null && mkdir /w && echo '"'"'{"status":"ok","v":"%s"}'"'"' > /w/health\nCMD ["busybox-extras","httpd","-f","-p","127.0.0.1:3000","-h","/w"]\n' "$1"
  else printf 'FROM alpine:3.20\nLABEL v=%s\nCMD ["sh","-c","exit 1"]\n' "$1"; fi > "$W/api/Dockerfile"
  docker build -q -t "$I:$3" "$W/api" >/dev/null
}
serving() { docker exec housekeeping-api wget -qO- http://127.0.0.1:3000/health 2>/dev/null; }
go() { APP_DIR="$W" bash "$ROOT/infrastructure/go-back.sh" > "$W/out" 2>&1; RC=$?; }
cd "$W" || exit 1
image old good previous; image new good latest; docker compose up -d --no-build >/dev/null 2>&1; sleep 2
echo "1. going back starts the version before"
s=$SECONDS; go; echo "    took $((SECONDS - s)) s"
check "reports done" grep -q '^GO_BACK=done$' "$W/out"; check "the version before answers" bash -c "[[ '$(serving)' == *old* ]]"
check "its web-server setting is back" grep -q '{remote}' "$W/infrastructure/Caddyfile"
jobs="$(docker exec housekeeping-api cat src/services/cleanup.js)"
check "it does not delete photos or blank guest details" bash -c '! grep -qE "Images|Photos|Guest" <<< "$1"' _ "$jobs"
check "its other jobs still run" grep -q 'autoCloseIdleSessions(logger)' <<< "$jobs"
echo "2. pressed again: refused, nothing changes"
go; check "refused" [ "$RC" != 0 ]; check "still the version before" bash -c "[[ '$(serving)' == *old* ]]"
echo "3. the version before cannot start: the newer one is started again"
docker compose down >/dev/null 2>&1; image broke broken previous; image new2 good latest; docker compose up -d --no-build >/dev/null 2>&1; sleep 2
go; check "reports failure" [ "$RC" != 0 ]; check "the newer version answers" bash -c "[[ '$(serving)' == *new2* ]]"
echo "4. a version before that works with the present web-server setting: the setting stays"
docker compose down >/dev/null 2>&1; echo 'header_up X-Real-IP {remote_host}' > infrastructure/Caddyfile
image recent good previous
printf 'FROM %s:previous\nRUN touch src/services/settings.js\n' "$I" | docker build -q -t "$I:previous" - >/dev/null
image new3 good latest; docker compose up -d --no-build >/dev/null 2>&1; sleep 2
go; check "reports done" grep -q '^GO_BACK=done$' "$W/out"; check "the version before answers" bash -c "[[ '$(serving)' == *recent* ]]"
check "the web-server setting is not touched" grep -q '{remote_host}' "$W/infrastructure/Caddyfile"
store_version() { # what its src/lib/r2.js knows
  docker compose down >/dev/null 2>&1; image before good previous
  printf 'FROM %s:previous\nRUN mkdir -p src/lib && echo "%s" > src/lib/r2.js\n' "$I" "$1" | docker build -q -t "$I:previous" - >/dev/null
  image new4 good latest; docker compose up -d --no-build >/dev/null 2>&1; sleep 2
}
echo "5. photos on AWS: a version that can only use Cloudflare is refused, one that can use AWS is not"
store_version 'R2_ACCOUNT_ID'; printf 'S3_ENDPOINT=https://s3.example\nPHOTOS2_BUCKET=second\n' > .env
go; check "refused" [ "$RC" != 0 ]; check "says why" grep -q 'photos are on AWS' "$W/out"; check "the newer version still answers" bash -c "[[ '$(serving)' == *new4* ]]"
store_version 'S3_ENDPOINT'; go; check "goes back" grep -q '^GO_BACK=done$' "$W/out"
echo "6. photos back on Cloudflare, AWS as second store: refused until told to continue"
store_version 'S3_ENDPOINT'; printf 'S3_ENDPOINT=\nPHOTOS2_BUCKET=second\n' > .env
go; check "refused" [ "$RC" != 0 ]; check "says why" grep -q 'would look missing' "$W/out"; check "the newer version still answers" bash -c "[[ '$(serving)' == *new4* ]]"
MISSING_PHOTOS=continue go; check "goes back when told to" grep -q '^GO_BACK=done$' "$W/out"
store_version 'S3_ENDPOINT PHOTOS2_BUCKET'; go; check "a version that reads the second store needs no question" grep -q '^GO_BACK=done$' "$W/out"
rm -f .env
[ "$FAILS" = 0 ] && echo "all go-back checks passed" || { cat "$W/out"; echo "$FAILS check(s) failed"; exit 1; }

#!/usr/bin/env bash
# Builds the real API image (apps/api/Dockerfile) and checks that the
# error-log volume is writable by the non-root API user with production's
# container settings (read-only root filesystem, no-new-privileges, named
# volume at /data/logs):
#   - a brand-new volume,
#   - an existing EMPTY root-owned volume (production's state before the fix),
#   - and documents that an existing NON-EMPTY root-owned volume is not fixed.
# Local or CI machines only:
#   ALLOW_LOCAL_DOCKER_TEST=1 bash infrastructure/test-log-volume.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1

[ "${ALLOW_LOCAL_DOCKER_TEST:-}" = 1 ] || { echo "Refusing to run: set ALLOW_LOCAL_DOCKER_TEST=1 (local/CI machines only)"; exit 2; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SUFFIX="$$"
IMAGE="hk-logvol-test:$SUFFIX"
NEW_VOL="hk-logvol-new-$SUFFIX"
OLD_VOL="hk-logvol-old-$SUFFIX"
FULL_VOL="hk-logvol-full-$SUFFIX"
FAILS=0

cleanup() {
  docker volume rm -f "$NEW_VOL" "$OLD_VOL" "$FULL_VOL" >/dev/null 2>&1
  docker image rm -f "$IMAGE" >/dev/null 2>&1
}
trap cleanup EXIT

check() { local d="$1"; shift; if "$@"; then echo "  ok   - $d"; else echo "  FAIL - $d"; FAILS=$((FAILS + 1)); fi; }
as_app() { # $1 volume, $2 shell command, run like production
  docker run --rm --read-only --tmpfs /tmp --security-opt no-new-privileges:true \
    -v "$1:/data/logs" --entrypoint sh "$IMAGE" -c "$2" 2>&1
}
as_root_alpine() { docker run --rm -v "$1:/data/logs" alpine:3.20 sh -c "$2" 2>&1; }

CONTEXT="$ROOT/apps/api"
command -v cygpath >/dev/null 2>&1 && CONTEXT="$(cygpath -w "$CONTEXT")"
echo "building the API image from apps/api/Dockerfile..."
docker build -q -t "$IMAGE" "$CONTEXT" >/dev/null || { echo "image build failed"; exit 1; }

echo "1. image"
check "API runs as uid 1001" [ "$(docker run --rm --entrypoint id "$IMAGE" -u)" = 1001 ]
check "/data/logs exists in the image, owned by uid 1001" [ "$(docker run --rm --entrypoint stat "$IMAGE" -c %u /data/logs)" = 1001 ]

echo "2. brand-new volume"
docker volume create "$NEW_VOL" >/dev/null
OUT="$(as_app "$NEW_VOL" 'echo one >> /data/logs/error.log && echo two >> /data/logs/error.log && stat -c "%u %a" /data/logs /data/logs/error.log && wc -l < /data/logs/error.log')"
check "writable and appendable by the app (dir 1001 755, file 1001 644, 2 lines)" [ "$(echo "$OUT" | tr '\n' ' ')" = "1001 755 1001 644 2 " ]

echo "3. existing empty root-owned volume (production's state)"
docker volume create "$OLD_VOL" >/dev/null
as_root_alpine "$OLD_VOL" true >/dev/null
check "starts root-owned and empty" [ "$(as_root_alpine "$OLD_VOL" 'stat -c %u /data/logs; ls -A /data/logs | wc -l' | tr '\n' ' ')" = "0 0 " ]
OUT="$(as_app "$OLD_VOL" 'touch /data/logs/error.log && stat -c %u /data/logs')"
check "after the new image mounts it: owned by 1001 and writable" [ "$OUT" = 1001 ]
OUT="$(as_app "$OLD_VOL" 'echo again >> /data/logs/error.log && echo ok')"
check "still writable after the container is recreated" [ "$OUT" = ok ]

echo "4. existing NON-empty root-owned volume (documented limitation)"
docker volume create "$FULL_VOL" >/dev/null
as_root_alpine "$FULL_VOL" 'echo old > /data/logs/old.log' >/dev/null
OUT="$(as_app "$FULL_VOL" 'touch /data/logs/error.log 2>/dev/null && echo writable || echo not-writable')"
check "not fixed by the image (needs a one-time chown of that volume)" [ "$OUT" = not-writable ]

if [ "$FAILS" -gt 0 ]; then echo "$FAILS check(s) failed"; exit 1; fi
echo "all log-volume checks passed"

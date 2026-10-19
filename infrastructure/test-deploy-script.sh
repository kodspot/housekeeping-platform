#!/usr/bin/env bash
# Tests the remote part of .github/workflows/deploy.yml without touching any
# server: the script is extracted from the workflow and run exactly as the
# workflow runs it (piped into `bash -se`), with fake git/docker/sleep.
#
#   bash infrastructure/test-deploy-script.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKFLOW="$ROOT/.github/workflows/deploy.yml"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILS=0

extract_script() { # $1 = workflow file -> remote script on stdout
  awk '/cat <<'"'"'REMOTE_SCRIPT'"'"'/{f=1; next} /^ *REMOTE_SCRIPT$/{f=0} f' "$1" | sed 's/^          //'
}

mkdir -p "$WORK/shims"
cat > "$WORK/shims/git" <<'EOF'
#!/usr/bin/env bash
echo "git $*" >> "$CALLS"
case "$1" in
  rev-parse) echo "$GIT_HEAD" ;;
  log) echo "abc1234 2026-10-20 test commit" ;;
esac
exit 0
EOF
cat > "$WORK/shims/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$WORK/shims/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
swallow() { [ "${STDIN_SWALLOW:-0}" = 1 ] && cat >/dev/null; return 0; }
case "$*" in
  "inspect --format {{.Image}} housekeeping-api") [ "${HAS_IMAGE:-1}" = 1 ] && { echo sha256:running; exit 0; } || exit 1 ;;
  "compose up"*--no-build*) echo rollback >> "$STATE" ;;
  "compose up"*--force-recreate*) [ "${UP_FAIL:-0}" = 1 ] && exit 1; echo new >> "$STATE" ;;
  "compose exec -T api wget"*)
    swallow
    last="$(tail -n 1 "$STATE" 2>/dev/null)"
    if [ "$READY" = always ] || { [ "$READY" = rollback ] && [ "$last" = rollback ]; }; then
      echo '{"status":"ok","database":"connected"}'; exit 0
    fi
    echo '{"status":"unavailable","database":"disconnected"}'; exit 8 ;;
  "compose exec -T api sh -c"*) swallow; echo "12: availableWorkShifts" ;;
  "inspect --format {{.RestartCount}} housekeeping-api") echo 0 ;;
esac
exit 0
EOF
chmod +x "$WORK/shims/"*

run_case() { # name, script-file, env assignments...
  local name="$1" script="$2"; shift 2
  local dir="$WORK/$name"
  mkdir -p "$dir/home/housekeeping-platform/apps/api/public"
  echo "availableWorkShifts" > "$dir/home/housekeeping-platform/apps/api/public/attendance.html"
  : > "$dir/calls"; : > "$dir/state"
  {
    printf 'export DEPLOY_SHA=%q GH_REPO_TOKEN=%q\n' "abc1234567" "fake-token"
    cat "$script"
  } | env -i PATH="$WORK/shims:/usr/bin:/bin:/usr/local/bin" HOME="$dir/home" CALLS="$dir/calls" STATE="$dir/state" \
        GIT_HEAD=abc1234567 READY=always HAS_IMAGE=1 STDIN_SWALLOW=0 "$@" bash -se > "$dir/out" 2>&1
  echo $? > "$dir/rc"
}
rc() { cat "$WORK/$1/rc"; }
out_has() { grep -q -- "$2" "$WORK/$1/out"; }
called() { grep -q -- "$2" "$WORK/$1/calls"; }
check() { # description, condition...
  local desc="$1"; shift
  if "$@"; then echo "  ok   - $desc"; else echo "  FAIL - $desc"; FAILS=$((FAILS + 1)); fi
}

NEW="$WORK/new.sh"
extract_script "$WORKFLOW" > "$NEW"
grep -q '^deploy_main$' "$NEW" || { echo "could not extract remote script"; exit 1; }

echo "1. success"
run_case success "$NEW"
check "exit 0" [ "$(rc success)" = 0 ]
check "prints success marker" out_has success '^DEPLOY_RESULT=success sha=abc1234567$'
check "keeps the RUNNING image for rollback" called success 'docker tag sha256:running housekeeping-platform-api:previous'
check "prunes dangling images" called success 'docker image prune -f'
check "does not restart caddy" bash -c "! grep -q 'compose restart caddy' '$WORK/success/calls'"

echo "2. success even if docker compose exec reads stdin (the original bug)"
run_case swallow "$NEW" STDIN_SWALLOW=1
check "exit 0" [ "$(rc swallow)" = 0 ]
check "still reaches the success marker" out_has swallow '^DEPLOY_RESULT=success sha=abc1234567$'

echo "3. new image never ready -> automatic rollback"
run_case rollback "$NEW" READY=rollback
check "exit non-zero" [ "$(rc rollback)" != 0 ]
check "rolls back to the previous image" called rollback 'docker tag housekeeping-platform-api:previous housekeeping-platform-api:latest'
check "recreates without rebuilding" called rollback 'docker compose up -d --no-build --force-recreate api'
check "reports rollback success" out_has rollback '\[ROLLBACK\] previous image is serving again'
check "reports failure" out_has rollback '^DEPLOY_RESULT=failed sha=abc1234567$'
check "no success marker" bash -c "! grep -q 'DEPLOY_RESULT=success' '$WORK/rollback/out'"

echo "4. never ready and no previous image"
run_case noprev "$NEW" READY=never HAS_IMAGE=0
check "exit non-zero" [ "$(rc noprev)" != 0 ]
check "no rollback attempted" bash -c "! grep -q -- '--no-build' '$WORK/noprev/calls'"
check "reports failure" out_has noprev '^DEPLOY_RESULT=failed'

echo "4b. new container cannot even be started -> automatic rollback"
run_case upfail "$NEW" UP_FAIL=1 READY=rollback
check "exit non-zero" [ "$(rc upfail)" != 0 ]
check "rolls back" called upfail 'docker compose up -d --no-build --force-recreate api'
check "reports rollback success" out_has upfail '\[ROLLBACK\] previous image is serving again'
check "reports the start failure" out_has upfail 'could not start the new API container'

echo "5. VM checkout does not match the workflow commit"
run_case mismatch "$NEW" GIT_HEAD=somethingelse
check "exit non-zero" [ "$(rc mismatch)" != 0 ]
check "stops before building" bash -c "! grep -q 'compose build' '$WORK/mismatch/calls'"

OLD="$WORK/old.sh"
if (cd "$ROOT" && MSYS_NO_PATHCONV=1 git show origin/main:.github/workflows/deploy.yml) > "$WORK/old.yml" 2>/dev/null && ! grep -q 'deploy_main' "$WORK/old.yml"; then
  extract_script "$WORK/old.yml" > "$OLD"
  echo "6. previous workflow under the same conditions (demonstration)"
  run_case oldswallow "$OLD" STDIN_SWALLOW=1
  check "old script exits 0 ..." [ "$(rc oldswallow)" = 0 ]
  check "... but silently skips everything after the health check" bash -c "! grep -q 'Deployment successful' '$WORK/oldswallow/out'"
fi

if [ "$FAILS" -gt 0 ]; then echo "$FAILS check(s) failed"; exit 1; fi
echo "all deploy-script checks passed"

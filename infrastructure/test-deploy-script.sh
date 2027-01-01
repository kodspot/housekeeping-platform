#!/usr/bin/env bash
# Tests the remote part of .github/workflows/deploy.yml without touching any
# server: the script is extracted from the workflow and run exactly as the
# workflow runs it (piped into `bash -se`), with fake git/docker/sleep.
#
#   bash infrastructure/test-deploy-script.sh
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKFLOW="${WORKFLOW:-$ROOT/.github/workflows/deploy.yml}" # deploy-dev.yml is tested the same way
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
cat > "$WORK/shims/crontab" <<'EOF'
#!/usr/bin/env bash
# Records what would be installed; never touches this machine's real schedule.
if [ "${1:-}" = "-" ]; then { echo "crontab install:"; cat; } >> "$CALLS"; else echo "crontab $*" >> "$CALLS"; fi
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
  "compose logs"*) echo "a log line that names a person" ;;
  "compose exec -T api sh -c if [ -d /data/logs ]"*) swallow; echo "api /data/logs: owner=1001:1001 mode=755 writable=yes" ;;
  "compose exec -T api sh -c"*) swallow; echo "12: availableWorkShifts" ;;
  "exec housekeeping-db pg_dump"*) [ "${DUMP_FAIL:-0}" = 1 ] && exit 1 ;;
  "inspect --format {{.RestartCount}} housekeeping-api") echo 0 ;;
  "inspect --format status="*) [ "${SNAPSHOT_FAIL:-0}" = 1 ] && exit 1; echo "status=running health=healthy started=t restarts=0 oomkilled=false image=sha256:x" ;;
  "ps --format {{.Names}} --filter name=^housekeeping-") echo housekeeping-api ;;
  "stats"*) [ "${SNAPSHOT_FAIL:-0}" = 1 ] && exit 1; echo "housekeeping-api mem=50MiB / 400MiB cpu=1.00%" ;;
  "logs --since 24h housekeeping-api")
    [ "${SNAPSHOT_FAIL:-0}" = 1 ] && exit 1
    printf '%s\n' '{"res":{"statusCode":200},"msg":"request completed"}' '{"res":{"statusCode":503},"msg":"request completed"}' \
      '{"err":{"code":"P2024"},"msg":"request failed"}' '{"msg":"Failed to write to error log /data/logs/error.log: EACCES"}' ;;
  "exec housekeeping-caddy sha256sum /etc/caddy/Caddyfile") [ -n "${CADDY_RUNNING_SUM:-}" ] && echo "$CADDY_RUNNING_SUM  /etc/caddy/Caddyfile" ;;
  "logs --since 24h housekeeping-caddy")
    [ "${SNAPSHOT_FAIL:-0}" = 1 ] && exit 1
    echo '{"level":"error","msg":"dial tcp 127.0.0.1:3000: connect: connection refused"}' ;;
esac
exit 0
EOF
chmod +x "$WORK/shims/"*

run_case() { # name, script-file, env assignments...
  local name="$1" script="$2"; shift 2
  local dir="$WORK/$name"
  mkdir -p "$dir/home/housekeeping-platform/apps/api/public"
  echo "availableWorkShifts" > "$dir/home/housekeeping-platform/apps/api/public/attendance.html"
  mkdir -p "$dir/home/housekeeping-platform/infrastructure"
  echo "app.example { reverse_proxy 127.0.0.1:3000 }" > "$dir/home/housekeeping-platform/infrastructure/Caddyfile"
  cp "$ROOT/infrastructure/backup-db.sh" "$dir/home/housekeeping-platform/infrastructure/"
  : > "$dir/calls"; : > "$dir/state"
  {
    printf 'export DEPLOY_SHA=%q GH_REPO_TOKEN=%q\n' "abc1234567" "fake-token"
    cat "$script"
  } | env -i PATH="$WORK/shims:/usr/bin:/bin:/usr/local/bin" HOME="$dir/home" CALLS="$dir/calls" STATE="$dir/state" \
        GIT_HEAD=abc1234567 READY=always HAS_IMAGE=1 STDIN_SWALLOW=0 DB_USER=hk DB_NAME=hk "$@" bash -se > "$dir/out" 2>&1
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
check "leaves Caddy alone when its running config cannot be read" bash -c "! grep -q 'force-recreate --no-deps caddy' '$WORK/success/calls'"

check "release snapshot before the build" bash -c "b=\$(grep -n 'RELEASE SNAPSHOT BEGIN (before)' '$WORK/success/out' | cut -d: -f1); n=\$(grep -n 'Building new API image' '$WORK/success/out' | cut -d: -f1); [ -n \"\$b\" ] && [ \"\$b\" -lt \"\$n\" ]"
check "snapshot counts the replaced container's log" out_has success '^api log 24h: requests=2 responses_5xx=1 errors_5xx=1 P2024=1 EACCES=1 memory_pressure=0$'
check "snapshot counts caddy upstream refusals" out_has success '^caddy log 24h: errors=1 connection_refused=1$'
check "release snapshot after the release, with log-dir state" out_has success '^api /data/logs: owner=1001:1001 mode=755 writable=yes$'
check "snapshot records memory" out_has success "^api mem=50MiB"
check "snapshot sections are closed" [ "$(grep -c '^=== RELEASE SNAPSHOT END' "$WORK/success/out")" = 2 ]
SNAP_SED="$(grep -o "sed -n '/^=== RELEASE SNAPSHOT BEGIN/,/^=== RELEASE SNAPSHOT END/p'" "$WORKFLOW")"
check "runner extracts exactly the snapshot sections" bash -c "[ -n \"\$1\" ] && eval \"\$1 '$WORK/success/out'\" > '$WORK/snap.txt' && [ \$(grep -c 'RELEASE SNAPSHOT BEGIN' '$WORK/snap.txt') = 2 ] && ! grep -q -e DEPLOY_RESULT -e 'Building new' '$WORK/snap.txt'" _ "$SNAP_SED"

echo "1b. snapshot commands fail -> deploy still succeeds"
run_case snapfail "$NEW" SNAPSHOT_FAIL=1
check "exit 0" [ "$(rc snapfail)" = 0 ]
check "prints success marker" out_has snapfail '^DEPLOY_RESULT=success sha=abc1234567$'
check "a failed log read is flagged, not reported as zero" out_has snapfail '^api log 24h: INCOMPLETE (log read exit 1'
check "complete log reads are not flagged" bash -c "! grep -q INCOMPLETE '$WORK/success/out'"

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
check "snapshot after the failed release" out_has rollback 'RELEASE SNAPSHOT BEGIN (after-failure)'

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

echo "6. Caddy config unchanged -> Caddy keeps running"
SUM="$(echo "app.example { reverse_proxy 127.0.0.1:3000 }" | sha256sum | cut -d' ' -f1)"
run_case caddy-same "$NEW" CADDY_RUNNING_SUM="$SUM"
check "exit 0" [ "$(rc caddy-same)" = 0 ]
check "does not recreate Caddy" bash -c "! grep -q 'force-recreate --no-deps caddy' '$WORK/caddy-same/calls'"
check "says it is unchanged" out_has caddy-same 'Caddy config unchanged'

echo "7. Caddy config changed -> Caddy is recreated, once"
run_case caddy-changed "$NEW" CADDY_RUNNING_SUM="0000000000000000000000000000000000000000000000000000000000000000"
check "exit 0" [ "$(rc caddy-changed)" = 0 ]
check "recreates Caddy" called caddy-changed 'docker compose up -d --force-recreate --no-deps caddy'
check "only once" [ "$(grep -c 'force-recreate --no-deps caddy' "$WORK/caddy-changed/calls")" = 1 ]
check "still reports success" out_has caddy-changed '^DEPLOY_RESULT=success sha=abc1234567$'

echo "8. the run deploys its own commit, not whatever the branch points at now (IMPROVEMENTS O14)"
run_case own "$NEW"
check "fetches the run's commit" bash -c "grep -q '^git fetch .* abc1234567' '$WORK/own/calls'"
check "checks out the run's commit" bash -c "grep -q -E '^git (reset --hard|checkout -f -B dev) abc1234567' '$WORK/own/calls'"
check "exit 0" [ "$(rc own)" = 0 ]

if [ "$(basename "$WORKFLOW")" = deploy-dev.yml ]; then
  echo "9. the dev deploy installs the nightly backup and the weekly restore check (master audit M1)"
  run_case cron "$NEW"
  check "nightly backup line" bash -c "grep -q 'bash infrastructure/backup-db.sh' '$WORK/cron/calls'"
  check "weekly restore check line" bash -c "grep -q 'bash infrastructure/restore-db.sh check' '$WORK/cron/calls'"
  check "exit 0" [ "$(rc cron)" = 0 ]
fi

# Both deploys: dev since #209, production since the January 2027 release.
echo "10. a fresh database dump before the migration; no dump, no migration (master plan 2.1)"
mkdir -p "$WORK/dump/home/backups/pre-deploy"
for i in 1 2 3; do touch -d "$((i + 1)) days ago" "$WORK/dump/home/backups/db-nightly$i.dump"; done
for i in 1 2 3 4 5 6 7; do touch -d "$((i + 1)) hours ago" "$WORK/dump/home/backups/pre-deploy/db-old$i.dump"; done
run_case dump "$NEW"
check "exit 0" [ "$(rc dump)" = 0 ]
check "dumps the database before the migration" bash -c "d=\$(grep -n 'exec housekeeping-db pg_dump' '$WORK/dump/calls' | head -n 1 | cut -d: -f1); m=\$(grep -n 'prisma migrate deploy' '$WORK/dump/calls' | head -n 1 | cut -d: -f1); [ -n \"\$d\" ] && [ -n \"\$m\" ] && [ \"\$d\" -lt \"\$m\" ]"
check "the dump is kept in the pre-deploy folder" bash -c "ls '$WORK/dump/home/backups/pre-deploy/'db-2*.dump >/dev/null 2>&1"
check "only the newest 5 pre-deploy dumps are kept" [ "$(ls -1 "$WORK/dump/home/backups/pre-deploy/"db-*.dump | wc -l)" = 5 ]
check "the nightly dumps are not pushed out" [ "$(ls -1 "$WORK/dump/home/backups/"db-*.dump | wc -l)" = 3 ]

run_case dumpfail "$NEW" DUMP_FAIL=1
check "dump fails -> exit non-zero" [ "$(rc dumpfail)" != 0 ]
check "no migration is run" bash -c "! grep -q 'prisma migrate deploy' '$WORK/dumpfail/calls'"
check "the new image is not started" bash -c "! grep -q 'compose up -d --remove-orphans --force-recreate api' '$WORK/dumpfail/calls'"
check ":latest points back at the running image" called dumpfail 'docker tag housekeeping-platform-api:previous housekeeping-platform-api:latest'
check "reports failure" out_has dumpfail '^DEPLOY_RESULT=failed sha=abc1234567$'

echo "11. hourly backup; off-site only when it is set; other schedule lines stay"
run_case hourly "$NEW"
check "every hour" called hourly '^10 \* \* \* \* .*bash infrastructure/backup-db.sh'
check "says the off-site backup is off" out_has hourly '^off-site backup: OFF$'
check "the weekly check uses the local dump" called hourly 'restore-db.sh check >>'
run_case offsite "$NEW" BACKUP_S3_BUCKET=b
check "the weekly check uses the off-site copy" called offsite 'restore-db.sh check-offsite >>'
check "the pre-deploy dump does not wait for the bucket" [ "$(rc offsite)" = 0 ]
check "the settings are in .env" grep -qx 'BACKUP_S3_BUCKET=b' "$WORK/offsite/home/housekeeping-platform/.env"

if [ "$(basename "$WORKFLOW")" = deploy.yml ]; then
  echo "12. a failed production deploy keeps the app's log on the server (the Actions log is public)"
  check "no log line in the output" bash -c "! grep -q 'names a person' '$WORK/rollback/out'"
  check "says where it is" out_has rollback '^app log kept on the server: ~/deploy-logs/api-.*lines: 1'
  check "the log is there" grep -rq 'names a person' "$WORK/rollback/home/deploy-logs"
fi

echo "13. a deploy never moves the photos to the other store: only the tested switch does"
AWS=https://s3.example
for c in "toaws||$AWS" "tocf|$AWS|"; do
  IFS='|' read -r name old new <<< "$c"
  mkdir -p "$WORK/$name/home/housekeeping-platform"; echo "S3_ENDPOINT=$old" > "$WORK/$name/home/housekeeping-platform/.env"
  run_case "$name" "$NEW" S3_ENDPOINT="$new"
  check "$name: exit non-zero" [ "$(rc "$name")" != 0 ]
  check "$name: says what to do" out_has "$name" 'Photo store'
  check "$name: nothing was touched" bash -c "[ ! -s '$WORK/$name/calls' ] && grep -qx 'S3_ENDPOINT=$old' '$WORK/$name/home/housekeeping-platform/.env'"
done
mkdir -p "$WORK/stays/home/housekeeping-platform"; echo "S3_ENDPOINT=$AWS" > "$WORK/stays/home/housekeeping-platform/.env"
run_case stays "$NEW" S3_ENDPOINT="$AWS"
check "the same store: the deploy runs" [ "$(rc stays)" = 0 ]

echo "14. a server that was handed over, or is being moved, refuses (infrastructure/move)"
mkdir -p "$WORK/retired/home"; echo "handed-over" > "$WORK/retired/home/housekeeping-platform-RETIRED"
run_case retired "$NEW"
check "exit non-zero" [ "$(rc retired)" != 0 ]
check "reports failure" out_has retired '^DEPLOY_RESULT=failed sha=abc1234567$'
check "neither git nor docker was used" [ ! -s "$WORK/retired/calls" ]

if [ "$(basename "$WORKFLOW")" = deploy.yml ]; then
  echo "15. the Oracle server: its own settings and both compose files; the Google server gets none of them"
  run_case oracle "$NEW" PROD_SERVER=oracle GOOGLE_SA_KEY=abc= VERTEX_AI_ENABLED=true OLD_SERVER_IP=192.0.2.1
  ENV="$WORK/oracle/home/housekeeping-platform/.env"
  check "exit 0" [ "$(rc oracle)" = 0 ]
  check "both compose files" grep -qx 'COMPOSE_FILE=docker-compose.yml:docker-compose.oracle.yml' "$ENV"
  check "the AI key and switch" bash -c "grep -qx 'GOOGLE_SA_KEY=abc=' '$ENV' && grep -qx 'VERTEX_AI_ENABLED=true' '$ENV'"
  check "the database is started before the dump when it does not run yet" bash -c "u=\$(grep -n 'compose up -d --wait .*db' '$WORK/oracle/calls' | head -n 1 | cut -d: -f1); d=\$(grep -n 'pg_dump' '$WORK/oracle/calls' | head -n 1 | cut -d: -f1); [ \"\$u\" -lt \"\$d\" ]"
  check "nothing of it on the Google server" bash -c "! grep -qE 'COMPOSE_FILE|GOOGLE_SA_KEY|VERTEX_AI_ENABLED|OLD_SERVER_IP' '$WORK/success/home/housekeeping-platform/.env'"

  echo "16. which server the runner goes to (fake ssh)"
  awk '/^        run: \|$/{f=1; next} /^      - name: Extract/{exit} f' "$WORKFLOW" | sed 's/^          //' > "$WORK/runner.sh"
  printf '#!/usr/bin/env bash\necho "ssh $*" >> "$CALLS"; cat > "$STATE"; echo "DEPLOY_RESULT=success sha=$DEPLOY_SHA"\n' > "$WORK/shims/ssh"
  printf '#!/usr/bin/env bash\necho "keyscan $*" >> "$CALLS"\n' > "$WORK/shims/ssh-keyscan"
  printf '#!/usr/bin/env bash\necho "192.0.2.1 STREAM"\n' > "$WORK/shims/getent"; chmod +x "$WORK/shims/"*
  runner() { # name, env...
    local d="$WORK/$1"; shift; mkdir -p "$d/home"; : > "$d/calls"; : > "$d/state"
    ( for v in $(grep -oE '^          [A-Z0-9_]+: ' "$WORKFLOW" | tr -d ' :'); do export "$v=v"; done
      export PROD_SERVER= ORACLE_HOST=new.example ORACLE_HOST_KEY='new.example ssh-ed25519 PINNED' GCP_HOST=old.example GCP_USERNAME=someone GOOGLE_SA_KEY= VERTEX_AI_ENABLED=
      export PATH="$WORK/shims:$PATH" HOME="$d/home" CALLS="$d/calls" STATE="$d/state" RUNNER_TEMP="$d" DEPLOY_SHA=abc1234567 "$@"
      cd "$ROOT" && bash "$WORK/runner.sh" ) > "$d/out" 2>&1; echo $? > "$d/rc"
  }
  runner to-google
  check "nothing chosen: the Google server, as before" bash -c "[ $(rc to-google) = 0 ] && grep -q 'accept-new.*someone@old.example' '$WORK/to-google/calls' && grep -q keyscan '$WORK/to-google/calls' && ! grep -qE 'export (GOOGLE_SA_KEY|PROD_SERVER)' '$WORK/to-google/state'"
  runner to-oracle PROD_SERVER=oracle GOOGLE_SA_KEY='{"private_key":"x"}'
  check "oracle: the new server, only with its pinned key" bash -c "[ $(rc to-oracle) = 0 ] && grep -q 'StrictHostKeyChecking=yes.*ubuntu@new.example' '$WORK/to-oracle/calls' && ! grep -q keyscan '$WORK/to-oracle/calls' && grep -qx 'new.example ssh-ed25519 PINNED' '$WORK/to-oracle/home/.ssh/known_hosts'"
  check "the AI key goes as one line of base64, AI on" bash -c "grep -q 'export GOOGLE_SA_KEY=eyJwcml2YXRlX2tleSI6IngifQ' '$WORK/to-oracle/state' && grep -qx 'export VERTEX_AI_ENABLED=true' '$WORK/to-oracle/state' && grep -qx 'export OLD_SERVER_IP=192.0.2.1' '$WORK/to-oracle/state'"
  runner no-ai PROD_SERVER=oracle
  check "no AI key: Vertex AI off" grep -qx 'export VERTEX_AI_ENABLED=false' "$WORK/no-ai/state"
  runner no-secret PROD_SERVER=oracle DATA_ENCRYPTION_KEY=
  check "an empty secret stops it before any server is touched" bash -c "[ $(rc no-secret) != 0 ] && [ ! -s '$WORK/no-secret/calls' ]"
fi

if [ "$FAILS" -gt 0 ]; then echo "$FAILS check(s) failed"; exit 1; fi
echo "all deploy-script checks passed"

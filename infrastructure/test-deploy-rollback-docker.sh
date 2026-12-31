#!/usr/bin/env bash
# Runs the remote part of .github/workflows/deploy.yml against REAL Docker
# Compose with a tiny stand-in API image, to prove that a deploy whose new
# image never becomes ready is rolled back to the image that was running.
#
# Only git and sleep are faked (and the global `docker image prune` is
# skipped). Local or CI machines only:
#   ALLOW_LOCAL_DOCKER_TEST=1 bash infrastructure/test-deploy-rollback-docker.sh
set -uo pipefail

[ "${ALLOW_LOCAL_DOCKER_TEST:-}" = 1 ] || { echo "Refusing to run: set ALLOW_LOCAL_DOCKER_TEST=1 (local/CI machines only)"; exit 2; }
if docker ps -a --format '{{.Names}}' | grep -qE '^housekeeping-(api|db|caddy)$' || docker volume ls -q | grep -q '^housekeeping-platform_'; then
  echo "Refusing to run: real KodSpot containers or volumes exist on this Docker host"
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REAL_DOCKER="$(command -v docker)"
WORK="$(mktemp -d)"
PROJ="$WORK/home/housekeeping-platform"
FAILS=0
IMAGES_TO_REMOVE=()

cleanup() {
  (cd "$PROJ" && "$REAL_DOCKER" compose down --remove-orphans >/dev/null 2>&1)
  "$REAL_DOCKER" image rm -f housekeeping-platform-api:latest housekeeping-platform-api:previous "${IMAGES_TO_REMOVE[@]}" >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

check() { local d="$1"; shift; if "$@"; then echo "  ok   - $d"; else echo "  FAIL - $d"; FAILS=$((FAILS + 1)); fi; }

mkdir -p "$PROJ/apps/api/public" "$PROJ/infrastructure" "$WORK/shims"
echo availableWorkShifts > "$PROJ/apps/api/public/attendance.html"
# The deploy dumps the database before a migration: the real script, against a stand-in
# database container that has a pg_dump and a pg_restore (a file /dump-fails in it makes the
# dump fail). The deploy writes the project's .env itself; run_deploy gives it DB_USER and DB_NAME.
cp "$ROOT/infrastructure/backup-db.sh" "$PROJ/infrastructure/"
cat > "$PROJ/docker-compose.yml" <<'EOF'
services:
  db:
    image: alpine:3.20
    container_name: housekeeping-db
    command: ["sh", "-c", "printf '#!/bin/sh\\n[ -f /dump-fails ] && exit 1\\necho stand-in dump\\n' > /usr/local/bin/pg_dump; printf '#!/bin/sh\\ncat > /dev/null\\n' > /usr/local/bin/pg_restore; chmod +x /usr/local/bin/pg_dump /usr/local/bin/pg_restore; exec sleep infinity"]
  api:
    build: ./apps/api
    container_name: housekeeping-api
    depends_on: [db]
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:3000/health || exit 1"]
      interval: 2s
      timeout: 2s
      retries: 3
      start_period: 2s
  caddy:
    image: alpine:3.20
    command: ["sleep", "infinity"]
    depends_on:
      api:
        condition: service_healthy
EOF

write_image() { # $1 = version label, $2 = good|broken|badmigration
  # Stand-in for `npx prisma migrate deploy`, which the deploy runs in a one-off
  # container before replacing the app. It fails only in a badmigration image.
  printf '#!/bin/sh\necho "(test) npx $*"\nexit %s\n' "$([ "$2" = badmigration ] && echo 1 || echo 0)" > "$PROJ/apps/api/npx"
  chmod +x "$PROJ/apps/api/npx"
  if [ "$2" != broken ]; then
    cat > "$PROJ/apps/api/Dockerfile" <<EOF
FROM alpine:3.20
LABEL version="$1"
RUN apk add --no-cache busybox-extras >/dev/null
COPY npx /usr/local/bin/npx
WORKDIR /app
RUN mkdir -p /www public && printf '{"status":"ok","version":"$1"}' > /www/health && echo availableWorkShifts > public/attendance.html
CMD ["busybox-extras", "httpd", "-f", "-p", "127.0.0.1:3000", "-h", "/www"]
EOF
  else
    cat > "$PROJ/apps/api/Dockerfile" <<EOF
FROM alpine:3.20
LABEL version="$1"
COPY npx /usr/local/bin/npx
CMD ["sh", "-c", "echo 'broken build $1'; exit 1"]
EOF
  fi
}

cat > "$WORK/shims/git" <<'EOF'
#!/usr/bin/env bash
case "$1" in rev-parse) echo "$DEPLOY_SHA" ;; log) echo "test commit" ;; esac
exit 0
EOF
cat > "$WORK/shims/sleep" <<'EOF'
#!/usr/bin/env bash
exec /bin/sleep 1
EOF
cat > "$WORK/shims/docker" <<EOF
#!/usr/bin/env bash
[ "\$1 \$2" = "image prune" ] && { echo "(test) global image prune skipped"; exit 0; }
exec "$REAL_DOCKER" "\$@"
EOF
chmod +x "$WORK/shims/"*

awk '/cat <<'"'"'REMOTE_SCRIPT'"'"'/{f=1; next} /^ *REMOTE_SCRIPT$/{f=0} f' "$ROOT/.github/workflows/deploy.yml" | sed 's/^          //' > "$WORK/remote.sh"
grep -q '^deploy_main$' "$WORK/remote.sh" || { echo "could not extract remote script"; exit 1; }

run_deploy() { # -> sets RC, OUT
  OUT="$WORK/out-$1"
  { printf 'export DEPLOY_SHA=%q GH_REPO_TOKEN=%q\n' "test-$1" "fake"; cat "$WORK/remote.sh"; } \
    | PATH="$WORK/shims:$PATH" HOME="$WORK/home" DB_USER=hk DB_NAME=hk bash -se > "$OUT" 2>&1
  RC=$?
}
running_image() { "$REAL_DOCKER" inspect --format '{{.Image}}' housekeeping-api 2>/dev/null; }
health() { "$REAL_DOCKER" exec housekeeping-api wget -qO- http://127.0.0.1:3000/health 2>/dev/null; }

echo "0. current production: v1"
write_image v1 good
(cd "$PROJ" && "$REAL_DOCKER" compose up -d --build --wait >/dev/null 2>&1) || { echo "could not start v1"; exit 1; }
V1="$(running_image)"
check "v1 serving" bash -c "[[ '$(health)' == *v1* ]]"

echo "1. deploy a broken build -> automatic rollback to v1"
write_image v2 broken
run_deploy broken
IMAGES_TO_REMOVE+=("$("$REAL_DOCKER" images -q --filter label=version=v2 | head -1)")
check "deploy fails" [ "$RC" != 0 ]
check "rollback reported" grep -q '\[ROLLBACK\] previous image is serving again' "$OUT"
check "failure marker, no success marker" bash -c "grep -q '^DEPLOY_RESULT=failed' '$OUT' && ! grep -q '^DEPLOY_RESULT=success' '$OUT'"
check "the v1 image is running again" [ "$(running_image)" = "$V1" ]
check "v1 answers /health" bash -c "[[ '$(health)' == *'\"status\":\"ok\"'*v1* ]]"

echo "2. deploy a good build -> success, v1 kept for rollback"
write_image v3 good
run_deploy good
V3="$(running_image)"
IMAGES_TO_REMOVE+=("$V3" "$V1")
check "deploy succeeds" [ "$RC" = 0 ]
check "success marker" grep -q '^DEPLOY_RESULT=success sha=test-good$' "$OUT"
check "v3 serving" bash -c "[[ '$(health)' == *v3* ]]"
check ":previous is the image that was running before (v1)" [ "$("$REAL_DOCKER" image inspect --format '{{.Id}}' housekeeping-platform-api:previous)" = "$V1" ]
check "release snapshot reads the real containers" bash -c "grep -q '^api: status=running health=' '$OUT' && grep -q '^=== RELEASE SNAPSHOT END (after) ===$' '$OUT'"
check "the database was dumped before the migration" bash -c "ls '$WORK/home/backups/pre-deploy/'db-*.dump >/dev/null 2>&1 && grep -q '^backup ok: ' '$OUT'"
echo "    release snapshot (after) from this run:"
sed -n '/^=== RELEASE SNAPSHOT BEGIN (after)/,/^=== RELEASE SNAPSHOT END (after)/p' "$OUT" | sed 's/^/      /'

echo "3. deploy a build whose database migration fails -> stops, v3 untouched"
write_image v4 badmigration
run_deploy badmigration
IMAGES_TO_REMOVE+=("$("$REAL_DOCKER" images -q --filter label=version=v4 | head -1)")
check "deploy fails" [ "$RC" != 0 ]
check "migration failure reported" grep -q 'database migration failed; the running app was not touched' "$OUT"
check "no rollback was needed" bash -c "! grep -q 'Rolling back to the previous image' '$OUT'"
check "failure marker, no success marker" bash -c "grep -q '^DEPLOY_RESULT=failed' '$OUT' && ! grep -q '^DEPLOY_RESULT=success' '$OUT'"
check "the v3 container kept running (never replaced)" [ "$(running_image)" = "$V3" ]
check "v3 still answers /health" bash -c "[[ '$(health)' == *v3* ]]"
check ":latest points back at the running v3 image" [ "$("$REAL_DOCKER" image inspect --format '{{.Id}}' housekeeping-platform-api:latest)" = "$V3" ]

echo "4. the database dump fails -> no migration, v3 untouched"
"$REAL_DOCKER" exec housekeeping-db sh -c 'touch /dump-fails'
write_image v5 good
run_deploy dumpfails
"$REAL_DOCKER" exec housekeeping-db sh -c 'rm -f /dump-fails'
IMAGES_TO_REMOVE+=("$("$REAL_DOCKER" images -q --filter label=version=v5 | head -1)")
check "deploy fails" [ "$RC" != 0 ]
check "dump failure reported" grep -q 'database dump failed; no migration was run and the running app was not touched' "$OUT"
check "no migration was run" bash -c "! grep -q '(test) npx prisma migrate deploy' '$OUT'"
check "the v3 container kept running (never replaced)" [ "$(running_image)" = "$V3" ]
check ":latest points back at the running v3 image" [ "$("$REAL_DOCKER" image inspect --format '{{.Id}}' housekeeping-platform-api:latest)" = "$V3" ]

if [ "$FAILS" -gt 0 ]; then
  echo "--- last deploy output ---"; tail -30 "$OUT"
  echo "$FAILS check(s) failed"; exit 1
fi
echo "all real-Docker rollback checks passed"

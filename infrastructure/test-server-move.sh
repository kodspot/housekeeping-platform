#!/usr/bin/env bash
# The whole server move, there and back, between two stand-in servers on this machine. Each is a container
# with its own Docker, sshd, PostgreSQL, Caddy and schedule; a third one gives the orders, as GitHub does.
# Real: move.sh, server.sh, the compose files, the Caddyfile, postgres, caddy, all database migrations,
# lib/crypto.js. Stand-in: the app (a small web server) and the certificate (from a made-up authority).
# The three have no internet. Local or CI machines only:
#   ALLOW_LOCAL_DOCKER_TEST=1 bash infrastructure/test-server-move.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1
[ "${ALLOW_LOCAL_DOCKER_TEST:-}" = 1 ] || { echo "Refusing to run: set ALLOW_LOCAL_DOCKER_TEST=1 (local/CI machines only)"; exit 2; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"; W="$(mktemp -d)"; N="hk-move-$$"; FAILS=0
OLD="$N-old"; NEW="$N-new"; RUNNER="$N-runner"; APPDOM=app.dev.kodspot.in
cleanup() { [ -n "${KEEP:-}" ] && return; docker rm -fv "$OLD" "$NEW" "$RUNNER" >/dev/null 2>&1; docker network rm "$N" >/dev/null 2>&1; docker image rm -f "$N" >/dev/null 2>&1; rm -rf "$W"; }
trap cleanup EXIT
check() { local d="$1"; shift; if "$@" >/dev/null 2>&1; then echo "  ok   - $d"; else echo "  FAIL - $d"; FAILS=$((FAILS + 1)); fi; }
not() { ! "$@"; }
in_() { local c="$1"; shift; docker exec -i "$c" bash -c "$1" </dev/null; }
sql() { docker exec -i "$1" docker exec -i housekeeping-db psql -U hk -d "$2" -v ON_ERROR_STOP=1 -qtAX -c "$3" </dev/null; }

echo "0. two servers and a runner"
cat > "$W/Dockerfile" <<'D'
FROM docker:28-dind
RUN apk add --no-cache bash openssh git coreutils curl sed grep gawk findutils openssl mawk tzdata flock >/dev/null && ln -sf "$(command -v mawk)" /usr/local/bin/awk \
  && ssh-keygen -A >/dev/null && mkdir -p /root/.ssh && chmod 700 /root/.ssh && sed -i 's/^root:[^:]*:/root:*:/' /etc/shadow \
  && printf '#!/bin/sh\necho "$2 STREAM $2"\n' > /usr/local/bin/getent && chmod +x /usr/local/bin/getent
D
docker build -q -t "$N" - < "$W/Dockerfile" >/dev/null || exit 1
for i in postgres:15-alpine caddy:2-alpine node:22-alpine; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null || exit 1; done
docker network create --internal "$N" >/dev/null
for c in "$OLD" "$NEW" "$RUNNER"; do docker run -d --privileged --name "$c" --network "$N" -e DOCKER_TLS_CERTDIR= "$N" >/dev/null || exit 1; done
ip_of() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
OLD_IP="$(ip_of "$OLD")"; NEW_IP="$(ip_of "$NEW")"; RUNNER_IP="$(ip_of "$RUNNER")"
for c in "$OLD" "$NEW"; do in_ "$c" '/usr/sbin/sshd; for i in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done'; done

# The code, as the servers fetch it, with a small stand-in for the app.
mkdir -p "$W/repo/apps/api/src"; cp -r "$ROOT/infrastructure" "$ROOT"/docker-compose*.yml "$W/repo/"
cp -r "$ROOT/apps/api/src/lib" "$W/repo/apps/api/src/"; printf '.env\n' > "$W/repo/.gitignore"
cat > "$W/repo/apps/api/server.js" <<'J'
// Stand-in for the app: health needs the database's port; /api/ip says which address the app sees.
const http = require('http'), net = require('net');
http.createServer((q, r) => {
  const send = (c, b) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(b)); };
  if (q.url === '/health') { const s = net.connect(5432, '127.0.0.1', () => { s.end(); send(200, { status: 'ok' }); }); return s.on('error', () => send(503, { status: 'unavailable' })); }
  if (q.url === '/api/ip') return send(200, { ip: q.headers['x-forwarded-for'], real: q.headers['x-real-ip'], host: q.headers.host, mail: process.env.SES_SMTP_HOST });
  send(200, { status: 'ok', commit: process.env.GIT_SHA, method: q.method });
}).listen(3000, '127.0.0.1');
process.on('SIGTERM', () => process.exit());
J
cat > "$W/repo/apps/api/Dockerfile" <<'D'
FROM node:22-alpine
WORKDIR /app
COPY . .
RUN mkdir -p /data/logs
ARG GIT_SHA=""
ENV GIT_SHA=$GIT_SHA
CMD ["node", "server.js"]
D
( cd "$W/repo" && git init -q . && git add -A && git -c user.name=t -c user.email=t@t commit -qm one && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m two ) 2>/dev/null
OLD_SHA="$(cd "$W/repo" && git rev-parse HEAD~1)"; NEW_SHA="$(cd "$W/repo" && git rev-parse HEAD)"; [ -n "$OLD_SHA" ] || exit 1
for c in "$OLD" "$NEW" "$RUNNER"; do
  tar -C "$W/repo" -cf - .git | docker exec -i "$c" sh -c 'mkdir -p /repo && tar -xf - -C /repo && git config --global --add safe.directory "*" && git -C /repo config core.bare true && git -C /repo config core.autocrlf false && git -C /repo config uploadpack.allowAnySHA1InWant true'
done
in_ "$RUNNER" "git clone -q /repo /code && cd /code && git checkout -q $NEW_SHA && ssh-keygen -q -t ed25519 -N '' -f /root/orders"
PUB="$(in_ "$RUNNER" 'cat /root/orders.pub')"
for c in "$OLD" "$NEW"; do in_ "$c" "echo '$PUB' > /root/.ssh/authorized_keys; chmod 600 /root/.ssh/authorized_keys"; done

# A made-up authority that the three trust, in the place where Caddy keeps Let's Encrypt's certificates.
in_ "$OLD" "mkdir -p /ca/caddy && cd /ca && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 90 -subj /CN=test-ca -keyout ca.key -out ca.crt
for d in $APPDOM dev.kodspot.in www.dev.kodspot.in; do p=caddy/certificates/acme-v02.api.letsencrypt.org-directory/\$d; mkdir -p \$p
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=\$d -keyout \$p/\$d.key -out r.csr; printf \"subjectAltName=DNS:\$d\" > ext
openssl x509 -req -in r.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 89 -extfile ext -out \$p/\$d.crt; echo '{\"sans\":[\"'\$d'\"],\"issuer_data\":{\"url\":\"https://example.invalid/\"}}' > \$p/\$d.json; done" 2>/dev/null
CA="$(in_ "$OLD" 'cat /ca/ca.crt')"
for c in "$OLD" "$NEW" "$RUNNER"; do in_ "$c" "echo '$CA' > /ca.crt; cat /ca.crt >> /etc/ssl/certs/ca-certificates.crt"; done
for c in "$OLD" "$NEW"; do
  docker save postgres:15-alpine caddy:2-alpine node:22-alpine | docker exec -i "$c" docker load >/dev/null || { echo "could not load the images"; exit 1; }
  in_ "$c" 'mkdir /c && cp /ca.crt /c && printf "FROM caddy:2-alpine\nCOPY ca.crt /tmp/ca.crt\nRUN cat /tmp/ca.crt >> /etc/ssl/certs/ca-certificates.crt\n" > /c/Dockerfile && docker build -q -t caddy:2-alpine /c' >/dev/null
done

# The old server at work: an older version of the app, all real tables, some made-up people.
KEY="$(printf 'ab%.0s' $(seq 32))"
in_ "$OLD" "cd /root && git clone -q /repo housekeeping-platform && cd housekeeping-platform && git checkout -q -B main $OLD_SHA
printf '%s\n' NODE_ENV=production DB_USER=hk DB_PASSWORD=pw DB_NAME=hkdb DATABASE_URL=postgresql://hk:pw@127.0.0.1:5432/hkdb JWT_SECRET=j COOKIE_SECRET=c ADMIN_KEY=a R2_ACCOUNT_ID=acc R2_ACCESS_KEY_ID=can-write R2_SECRET_ACCESS_KEY=can-write-secret R2_BUCKET_NAME=b APP_URL=https://$APPDOM SES_SMTP_HOST=mail.example ALERT_WEBHOOK_URL=https://alert.example PHOTOS2_KEY_ID=can-write PHOTOS2_SECRET=can-write-secret BACKUP_S3_SECRET=can-write-secret BACKUP_PREFIX=google DATA_ENCRYPTION_KEY=$KEY > .env
export COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml GIT_SHA=$OLD_SHA
docker compose build -q api && docker compose up -d --wait db && docker compose run --rm --no-deps -T caddy tar -C /data -xf - < <(tar -C /ca -cf - caddy)
printf '# my schedule\n15 2 * * * cd housekeeping-platform && bash infrastructure/backup-db.sh\n0 3 * * 0 docker system prune -af\n' | crontab -" >/dev/null 2>"$W/old-err" || { cat "$W/old-err"; exit 1; }
sleep 3
{ for f in "$ROOT"/apps/api/prisma/migrations/*/migration.sql; do cat "$f"; echo; done
  cat <<SQL
CREATE TABLE _prisma_migrations (id varchar(36) PRIMARY KEY, migration_name text, finished_at timestamptz, rolled_back_at timestamptz);
INSERT INTO _prisma_migrations SELECT g::text, 'm' || g, now(), NULL FROM generate_series(1, 45) g;
CREATE TABLE test_types (id serial PRIMARY KEY, f double precision, t timestamptz, j jsonb, b bytea, s text, i interval);
INSERT INTO test_types (f, t, j, b, s, i) SELECT random() / 3, clock_timestamp(), '{"b":1,"a":[null,"é"]}', '\x00ff', E'line\nतीन|' || g, '1 day 2 hours' FROM generate_series(1, 20000) g;
INSERT INTO "Organization" (id, name, slug, "updatedAt") SELECT 'org' || g, 'Invented hospital ' || g, 'inv-' || g, now() FROM generate_series(1, 3) g;
SQL
  in_ "$OLD" "docker run --rm -i -e DATA_ENCRYPTION_KEY=$KEY housekeeping-platform-api node -e '
    const { encryptField: e } = require(\"/app/src/lib/crypto\");
    for (let i = 0; i < 300; i++) console.log(\`INSERT INTO \"Worker\" (id, \"orgId\", name, \"aadharNo\", \"bloodGroup\", \"updatedAt\") VALUES (\\x27w\${i}\\x27, \\x27org\${i % 3 + 1}\\x27, \\x27Person \${i * 7 % 300}\\x27, \\x27\${e(\"1234 \" + i)}\\x27, \\x27\${i % 9 ? e(\"O+\") : \"AB+\"}\\x27, now());\`);
    console.log(\`UPDATE \"Organization\" SET \"aiApiKey\" = \\x27\${e(\"some key\")}\\x27 WHERE id = \\x27org1\\x27;\`);'"
} > "$W/data.sql"
docker exec -i "$OLD" docker exec -i housekeeping-db psql -U hk -d hkdb -v ON_ERROR_STOP=1 -q < "$W/data.sql" >/dev/null 2>"$W/sql-err" || { tail -5 "$W/sql-err"; exit 1; }
in_ "$OLD" 'cd /root/housekeeping-platform && COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml docker compose up -d --no-build' >/dev/null 2>"$W/old-err" || { cat "$W/old-err"; exit 1; }

get() { in_ "$RUNNER" "curl -s --max-time 40 ${3:-} --resolve $APPDOM:443:$1 https://$APPDOM$2"; }
code() { get "$1" "$2" "-o /dev/null -w %{http_code} ${3:-}"; }
move() { # action -> RC, $W/out
  local t=$SECONDS
  in_ "$RUNNER" "cd /code && PAIR=${PAIR:-practice} DOMAIN=dev.kodspot.in OLD_HOST=$OLD_IP OLD_USER=root OLD_KEY=\"\$(cat /root/orders)\" OLD_APP_NAME=housekeeping-platform OLD_COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml \
    NEW_HOST=$NEW_IP NEW_USER=root NEW_KEY=\"\$(cat /root/orders)\" NEW_HOST_KEY='${HOSTKEY:-$NEW_IP $(in_ "$NEW" 'cut -d" " -f1,2 /etc/ssh/ssh_host_ed25519_key.pub')}' NEW_APP_NAME=${NEW_APP:-kodspot-practice} CODE_SHA=$NEW_SHA GIT_URL=file:///repo bash infrastructure/move/move.sh $1" > "$W/out" 2>&1; RC=$?
  cat "$W/out" >> "$W/all-out"; echo "    ($1: $((SECONDS - t)) s)"; [ -z "${SHOW:-}" ] || cat "$W/out"
}
step_on() { in_ "$NEW" "PAIR=practice APP_NAME=kodspot-practice DOMAIN=dev.kodspot.in PEER_IP=$OLD_IP RUN=test CODE_SHA=x GIT_URL=x bash /root/server-move/practice/tools/server.sh $1" > "$W/out" 2>&1; }
no_keys() { for c in "$OLD" "$NEW"; do in_ "$c" '! grep -q kodspot-server-move ~/.ssh/authorized_keys && ! ls ~/server-move/*/key' || return 1; done; }
MARK_OLD=/root/housekeeping-platform-RETIRED; ENV_NEW=/root/kodspot-practice/.env
for i in $(seq 30); do [ "$(code "$OLD_IP" /api/health/live)" = 200 ] && break; sleep 1; done
check "the old server works (certificate checked)" [ "$(code "$OLD_IP" /api/health/live)" = 200 ]

echo "1. trial: a copy on the new server, the old one is not stopped"
BEFORE="$(in_ "$OLD" 'docker inspect -f "{{.State.StartedAt}}" housekeeping-api housekeeping-caddy housekeeping-db')"
HOSTKEY="$NEW_IP ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJmB2GqvrBC7MwT4pm1bxEr2b7mIQr7cAvAEKKvlnSQx"; move trial; unset HOSTKEY
check "a server with another host key is refused" bash -c '[ "$1" != 0 ] && grep -q "Host key verification failed" "$2"' _ "$RC" "$W/out"
move trial
check "trial succeeds" [ "$RC" = 0 ]
check "the old server's app, website and database were not restarted" [ "$BEFORE" = "$(in_ "$OLD" 'docker inspect -f "{{.State.StartedAt}}" housekeeping-api housekeeping-caddy housekeeping-db')" ]
check "reading works on the copy" [ "$(code "$NEW_IP" /api/health/live)" = 200 ]
check "saving is refused on the copy, with a 503" [ "$(code "$NEW_IP" /api/cleaning-records '-X POST')/$(code "$NEW_IP" /api/x '-X DELETE')" = 503/503 ]
check "signing in is allowed on the copy" [ "$(code "$NEW_IP" /api/auth/login '-X POST')" = 200 ]
check "no email, no alert, no photo key that can write" in_ "$NEW" "grep -qx SES_SMTP_HOST= $ENV_NEW && grep -qx ALERT_WEBHOOK_URL= $ENV_NEW && ! grep -q can-write $ENV_NEW"
check "the copy asks nobody for a certificate" in_ "$NEW" '! docker logs housekeeping-caddy 2>&1 | grep -qiE "obtaining|acme"'
check "the temporary key is gone from both servers" no_keys
check "own project, so own volumes" in_ "$NEW" 'docker volume ls -q | grep -qx kodspot-practice_postgres-data && ! docker volume ls -q | grep -q housekeeping-platform'

echo "2. the checks find what they must find"
sql "$NEW" postgres 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $$hkdb$$' >/dev/null; sql "$NEW" postgres 'CREATE DATABASE hkdb_incoming TEMPLATE hkdb'
check "an equal copy passes" step_on "compare trial"
sql "$NEW" hkdb_incoming "UPDATE test_types SET f = f + 1e-15 WHERE id = 777"
check "one changed number in 20000 rows is found" not step_on "compare trial"; check "... and only the number of tables is shown" grep -q '(1 of [0-9]* tables differ' "$W/out"
sql "$NEW" hkdb_incoming "UPDATE test_types SET f = f - 1e-15 WHERE id = 777; UPDATE test_types SET f = (SELECT f FROM test_types WHERE id = 778) WHERE id = 777"
check "one row that took another row's value is found" not step_on "compare trial"
sql "$NEW" hkdb_incoming 'DROP INDEX "User_email_idx"'
check "a missing index is found" not step_on "compare trial"; check "... it is in the details" in_ "$NEW" 'grep -q "User_email_idx" /root/server-move/practice/differences-test.txt'
check "the right key opens every protected detail" step_on "decrypt new"
in_ "$NEW" "sed -i 's/^DATA_ENCRYPTION_KEY=ab/DATA_ENCRYPTION_KEY=cd/' $ENV_NEW"
check "a wrong key is refused" not step_on "decrypt new"; check "... in plain words" grep -q 'do NOT open' "$W/out"
in_ "$NEW" "sed -i 's/^DATA_ENCRYPTION_KEY=.*/DATA_ENCRYPTION_KEY=/' $ENV_NEW"; check "no key is refused" not step_on "decrypt new"

echo "3. the restore fails in the middle of the move: the old server works again by itself"
in_ "$NEW" 'docker exec housekeeping-db mv /usr/local/bin/pg_restore /usr/local/bin/pg_restore.off'
move move
check "the move reports failure" [ "$RC" != 0 ]; check "the old server was stopped before that" grep -q 'a test insert was refused' "$W/out"
check "the old website answers" [ "$(code "$OLD_IP" /api/health/live)/$(code "$OLD_IP" /api/cleaning-records '-X POST')" = 200/200 ]
check "the old database accepts changes" sql "$OLD" hkdb "INSERT INTO test_types (s) VALUES ('after the failure')"
check "deploys are allowed again" not in_ "$OLD" "ls $MARK_OLD"; check "the app starts again after a restart of the server" in_ "$OLD" '[ "$(docker inspect -f "{{.HostConfig.RestartPolicy.Name}}" housekeeping-api)" = unless-stopped ]'
check "the copy's app is stopped" in_ "$NEW" '[ "$(docker inspect -f "{{.State.Running}}" housekeeping-api)" = false ]'
in_ "$NEW" 'docker exec housekeeping-db mv /usr/local/bin/pg_restore.off /usr/local/bin/pg_restore'

echo "4. move"
refused() { [ "$RC" != 0 ] && grep -qE '^\[FAIL\] .*(nothing was changed|use the way back)' "$W/out"; }
move hand-over; check "hand-over before the move is refused" refused
move move
check "move succeeds" [ "$RC" = 0 ]
check "the old address shows the maintenance page" bash -c '[[ "$1" == *"Short maintenance"* ]]' _ "$(get "$OLD_IP" /some-hospital/supervisor)"
H="$(get "$OLD_IP" /api/cleaning-records '-i -X POST')"
check "phones get a 503 in JSON with Retry-After" bash -c '[[ "${1,,}" == *" 503"*"application/json"*"retry-after: 120"* || "${1,,}" == *" 503"*"retry-after: 120"*"application/json"* ]] && [[ "$1" == *MAINTENANCE* ]]' _ "$H"
check "the old database refuses changes" not sql "$OLD" hkdb "INSERT INTO test_types (s) VALUES ('x')"
check "the row written after the failed move came along" [ "$(sql "$NEW" hkdb "SELECT count(*) FROM test_types WHERE s = 'after the failure'")" = 1 ]
check "the new one has the live settings" in_ "$NEW" "grep -qx SES_SMTP_HOST=mail.example $ENV_NEW && grep -qx R2_ACCESS_KEY_ID=can-write $ENV_NEW && grep -qx PHOTOS2_SECRET=can-write-secret $ENV_NEW && grep -qx BACKUP_PREFIX=oracle $ENV_NEW"
check "still closed for saving" [ "$(code "$NEW_IP" /api/cleaning-records '-X POST')" = 503 ]
check "the trial database is kept" [ "$(sql "$NEW" postgres "SELECT count(*) FROM pg_database WHERE datname LIKE 'hkdb_before_%'")" -ge 1 ]
in_ "$OLD" 'bash /root/housekeeping-platform/infrastructure/go-back.sh' > "$W/go" 2>&1; check "go-back is refused on the old server" grep -q '^GO_BACK=failed: KodSpot is moving' "$W/go"

echo "5. hand-over"
NEWW=/root/server-move/practice
in_ "$NEW" "cp $NEWW/Caddyfile.live /tmp/live && echo 'not a setting {' > $NEWW/Caddyfile.live"
move hand-over; check "it fails when the new web server cannot go live" [ "$RC" != 0 ]; check "... visitors see the maintenance page" [ "$(code "$OLD_IP" /api/x '-X POST')" = 503 ]
in_ "$NEW" "cat /tmp/live > $NEWW/Caddyfile.live"
move hand-over
check "hand-over succeeds" [ "$RC" = 0 ]
check "the old address is answered by the new server" bash -c '[[ "$1" == *"$2"* ]]' _ "$(get "$OLD_IP" /api/health/live)" "$NEW_SHA"
check "saving works, at both addresses" [ "$(code "$OLD_IP" /api/cleaning-records '-X POST')/$(code "$NEW_IP" /api/cleaning-records '-X POST')" = 200/200 ]
FAKE="-H 'X-Forwarded-For: 9.9.9.9' -H 'X-Real-IP: 9.9.9.9'"
SEEN="\"ip\":\"$RUNNER_IP\",\"real\":\"$RUNNER_IP\",\"host\":\"$APPDOM\""
check "through the old server the app sees the visitor's own address" bash -c '[[ "$1" == *"$2"* ]]' _ "$(get "$OLD_IP" /api/ip)" "$SEEN"
check "... an invented address is ignored there" bash -c '[[ "$1" == *"$2"* ]]' _ "$(get "$OLD_IP" /api/ip "$FAKE")" "$SEEN"
check "... and straight at the new server" bash -c '[[ "$1" == *"$2"* ]]' _ "$(get "$NEW_IP" /api/ip "$FAKE")" "$SEEN"
check "every schedule line on the old server is off" in_ "$OLD" '! crontab -l | grep -vE "^(#|$)"'
check "the new server asks nobody for the app's certificate" in_ "$NEW" "! docker logs housekeeping-caddy 2>&1 | grep -i obtain | grep -q $APPDOM"
move move; check "moving again is refused (it would put old data over new)" refused
move trial; check "a trial is refused too" refused
move unfreeze; check "unfreeze is refused" refused; check "the new server still runs" [ "$(code "$OLD_IP" /api/health/live)" = 200 ]
move hand-over; check "hand-over can be pressed twice" [ "$RC" = 0 ]

echo "6. way back, with a record made on the new server"
sql "$NEW" hkdb "INSERT INTO test_types (s) VALUES ('made on the new server')"
in_ "$OLD" 'docker exec housekeeping-db mv /usr/local/bin/pg_restore /usr/local/bin/pg_restore.off'
move way-back
check "it fails when the old server cannot restore" [ "$RC" != 0 ]; check "... and the new server works again, at both addresses" [ "$(code "$OLD_IP" /api/x '-X POST')/$(code "$NEW_IP" /api/x '-X POST')" = 200/200 ]
in_ "$OLD" 'docker exec housekeeping-db mv /usr/local/bin/pg_restore.off /usr/local/bin/pg_restore'
in_ "$OLD" "cp $NEWW/Caddyfile.live /tmp/live && echo 'not a setting {' > $NEWW/Caddyfile.live"
move way-back; check "it fails when the old web server cannot go live" [ "$RC" != 0 ]; check "... visitors see the maintenance page" [ "$(code "$NEW_IP" /api/x '-X POST')" = 503 ]
in_ "$OLD" "cat /tmp/live > $NEWW/Caddyfile.live"
move way-back
check "way back, started again, goes on where it stopped" not grep -q 'new server: dump' "$W/out"
check "way back succeeds" [ "$RC" = 0 ]
check "the record is on the old server" [ "$(sql "$OLD" hkdb "SELECT count(*) FROM test_types WHERE s = 'made on the new server'")" = 1 ]
check "the old app answers, at both addresses" bash -c '[[ "$1" == *"$3"* && "$2" == *"$3"* ]]' _ "$(get "$OLD_IP" /api/health/live)" "$(get "$NEW_IP" /api/health/live)" "$OLD_SHA"
check "through the new server the app sees the visitor's own address" bash -c '[[ "$1" == *"$2"* ]]' _ "$(get "$NEW_IP" /api/ip "$FAKE")" "$SEEN"
check "saving works on the old server" sql "$OLD" hkdb "INSERT INTO test_types (s) VALUES ('old again')"
check "the schedule is back" in_ "$OLD" '[ "$(crontab -l | grep -cvE "^(#|$)")" = 2 ] && ! crontab -l | grep -q MOVED'
check "the old database from before is kept" [ "$(sql "$OLD" postgres "SELECT count(*) FROM pg_database WHERE datname LIKE 'hkdb_before_%'")" = 1 ]
check "deploys are refused on the new server now" in_ "$NEW" 'ls /root/kodspot-practice-RETIRED'

echo "7. move again and change one's mind: unfreeze"
move move; check "move succeeds again" [ "$RC" = 0 ]
in_ "$NEW" 'mv /repo /repo.off'; move move
check "a repeated move that cannot even prepare fails" [ "$RC" != 0 ]; check "... and the old server works again by itself" [ "$(code "$OLD_IP" /api/x '-X POST')" = 200 ]
in_ "$NEW" 'mv /repo.off /repo'; move move; check "move succeeds after that" [ "$RC" = 0 ]
move unfreeze; check "unfreeze succeeds" [ "$RC" = 0 ]; check "the old server works" [ "$(code "$OLD_IP" /api/x '-X POST')" = 200 ]
check "the copy's app is stopped (nothing is sent twice)" in_ "$NEW" '[ "$(docker inspect -f "{{.State.Running}}" housekeeping-api)" = false ]'

echo "8. production on the server where the practice ran"
PAIR=production NEW_APP=housekeeping-platform move trial; check "the production trial succeeds" [ "$RC" = 0 ]
check "the practice data is kept, apart" in_ "$NEW" 'docker volume ls -q | grep -qx kodspot-practice_postgres-data && docker volume ls -q | grep -qx housekeeping-platform_postgres-data && [ "$(docker inspect -f "{{index .Config.Labels \"com.docker.compose.project\"}}" housekeeping-db)" = housekeeping-platform ]'
check "a practice step leaves production's app alone" not step_on stop; check "... it still runs" in_ "$NEW" '[ "$(docker inspect -f "{{.State.Running}}" housekeeping-api)" = true ]'
move trial; check "practice never stops production" bash -c '[ "$1" != 0 ] && grep -q "practice never stops it" "$2"' _ "$RC" "$W/out"

docker exec -d "$NEW" flock /root/server-move/lock sleep 8; sleep 1; t=$SECONDS; step_on host-key
check "a step waits until the one before has ended" [ $((SECONDS - t)) -ge 4 ]
in_ "$RUNNER" "cd /code && sed -i 's/^step \"tools on both servers\" tools/step waiting sleep 30/' infrastructure/move/move.sh && PAIR=practice DOMAIN=d OLD_HOST=$OLD_IP OLD_USER=root OLD_KEY=k OLD_APP_NAME=a NEW_HOST=$NEW_IP NEW_USER=root NEW_KEY=k NEW_HOST_KEY=k NEW_APP_NAME=b CODE_SHA=x GIT_URL=x timeout -s TERM 2 bash infrastructure/move/move.sh trial" > "$W/term" 2>&1
check "a cancelled run never says success" bash -c 'grep -q "^MOVE_RESULT=failed" "$1" && ! grep -q "=success" "$1"' _ "$W/term"

echo "9. nothing private was printed"
check "no secret, person, address of a table or key" not grep -qE "can-write|$KEY|Invented|Person |PRIVATE|aadhar|Worker|mail\.example|ssh-ed25519" "$W/all-out"
check "the temporary key is gone" no_keys

[ "$FAILS" = 0 ] && echo "all server-move checks passed" || { echo "--- last output"; tail -40 "$W/out"; for c in "$OLD" "$NEW"; do echo "--- details ($c)"; in_ "$c" 'tail -40 /root/server-move/practice/details.log'; done; echo "$FAILS check(s) failed"; exit 1; }

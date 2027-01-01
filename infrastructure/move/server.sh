#!/usr/bin/env bash
# One step of the server move, run ON a server by infrastructure/move/move.sh (which copies this folder
# there first). Prints only what may be public; everything else goes to details.log on the server
# (readable by its user only). Every step can be run again.
# Settings from move.sh: PAIR (production|practice), APP_NAME (folder of the app in the home folder),
# DOMAIN, PEER_IP (the other server), RUN (time of this run), and for the new server CODE_SHA, GIT_URL,
# GOOGLE_SA_KEY, VERTEX_AI_ENABLED, TRIAL_PHOTO_ID, TRIAL_PHOTO_SECRET.
#
# The file <app>-RETIRED makes deploy, go-back and this tool refuse. Its first word says why:
#   frozen = stopped during a move; waiting = a copy that is not live yet; handed-over = visitors are passed on.
set -Eeuo pipefail
umask 077

CMD="${1:?step}"; shift || true
TOOLS="$(cd "$(dirname "$0")" && pwd)"
WORK="$(dirname "$TOOLS")"
APP="$HOME/$APP_NAME"
MARK="$APP-RETIRED"
PROJECT="$(basename "$APP")"
mkdir -p "$WORK/in"
exec 3>&1 >>"$WORK/details.log" 2>&1
# One step at a time on this server: after a cancelled run its last step still ends before the next one starts.
exec 9>"$HOME/server-move/lock"; flock -w 900 9 || { echo "[FAIL] another step still runs on this server" >&3; exit 1; }
echo "=== $RUN $CMD $*"

say() { echo "$*" >&3; echo "$*"; }
die() { trap - ERR; say "[FAIL] $*"; exit 1; }
trap 'say "[FAIL] step $CMD stopped (line $LINENO); the reason is in server-move/$PAIR/details.log on that server"' ERR

setting() { grep -E "^$1=" "$APP/.env" | tail -n 1 | cut -d= -f2-; }
names() { DB="$(setting DB_NAME)"; DBU="$(setting DB_USER)"; [ -n "$DB" ] && [ -n "$DBU" ] || die "the app's settings name no database"; }
q() { local d="$1"; shift; docker exec -i housekeeping-db psql -U "$DBU" -d "$d" -v ON_ERROR_STOP=1 -qtAX "$@"; }
mark() { [ -e "$MARK" ] && cut -d' ' -f1 < "$MARK" | head -n 1 || echo active; }
set_mark() { echo "$1 since $(date -u +%FT%TZ) (infrastructure/move)" > "$MARK"; }
api_runs() { [ "$(docker inspect -f '{{.State.Running}}' housekeeping-api 2>/dev/null)" = true ]; }
healthy() {
  local i
  for i in $(seq 1 60); do
    docker exec housekeeping-api wget -qO- http://127.0.0.1:3000/health 2>/dev/null </dev/null | grep -q '"status":"ok"' && return 0
    sleep 2
  done
  docker logs --tail 80 housekeeping-api || true
  return 1
}
# The web server at address $1 answers GET $2 with status $3 (certificate checked).
answers() {
  local i c
  for i in $(seq 1 30); do
    c="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "app.$DOMAIN:443:$1" "https://app.$DOMAIN$2" || true)"
    [ "$c" = "$3" ] && return 0
    sleep 1
  done
  echo "expected $3, got $c"; return 1
}
free_gb() { [ "$(df -Pk "$HOME" | awk 'NR == 2 { print $4 }')" -ge $(($1 * 1024 * 1024)) ] || die "less than $1 GB of free disk"; }
kick() { q postgres -c "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '$1' AND pid <> pg_backend_pid()"; }

# The web server's setting: live | live-behind (live, and the other server passes visitors on) |
# maintenance | waiting (a copy: nothing can be saved except a sign-in) | forward (to the other server).
web() {
  local cf="$APP/infrastructure/Caddyfile" live="$WORK/Caddyfile.live" cert
  head -n 1 "$cf" | grep -q '^# server-move:' || cp "$cf" "$live"
  cp "$cf" "$WORK/Caddyfile.before"
  case "$1" in
    live) cat "$live" > "$WORK/Caddyfile.next" ;;
    live-behind) sed "s#{\$OLD_SERVER_IP:127.0.0.1/32}#$PEER_IP#" "$live" > "$WORK/Caddyfile.next" ;;
    maintenance | forward) sed "s#PEER_IP#$PEER_IP#g" "$TOOLS/Caddyfile.$1" > "$WORK/Caddyfile.next" ;;
    waiting)
      # The copied certificate is named as a file: this web server then asks nobody for a certificate.
      cert="$(cd "$APP" && docker compose run --rm --no-deps -T caddy sh -c "ls -t /data/caddy/certificates/*/app.$DOMAIN/app.$DOMAIN.crt | head -n 1" </dev/null)"
      [ -n "$cert" ] || die "the old server's certificate was not copied"
      { echo "# server-move: waiting"
        sed "s#CERT#${cert%.crt}#g" "$TOOLS/Caddyfile.waiting" > "$WORK/waiting.part"
        awk -v part="$WORK/waiting.part" '/^# Redirect naked domain/ { exit } { print } /^app\..*\{$/ { while ((getline l < part) > 0) print l }' "$live"
      } > "$WORK/Caddyfile.next"
      grep -q '@saving' "$WORK/Caddyfile.next" || die "the waiting page could not be prepared" ;;
    *) die "unknown web setting" ;;
  esac
  cat "$WORK/Caddyfile.next" > "$cf"; chmod 644 "$cf"
  cd "$APP"
  if ! docker compose run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile </dev/null; then
    cat "$WORK/Caddyfile.before" > "$cf"; die "the web server refuses its new setting; the one before stays"
  fi
  docker compose up -d --no-deps --force-recreate caddy </dev/null
}

cron_off() { # every schedule line: backups of a stopped database, and the weekly clean-up that would remove the way back
  local now; now="$(crontab -l 2>/dev/null || true)"
  grep -qvE '^[[:space:]]*(#|$)' <<< "$now" || return 0
  { echo "#MOVED-NOTE# KodSpot runs on another server. Lines marked #MOVED# are off; to restore one, remove the mark (the way back does it)."
    sed -E '/^#MOVED-NOTE#/d; /^[[:space:]]*(#|$)/!s/^/#MOVED# /' <<< "$now"; } | crontab -
}
cron_on() { { crontab -l 2>/dev/null || true; } | grep -q '^#MOVED' || return 0; crontab -l | sed -E '/^#MOVED-NOTE#/d; s/^#MOVED# //' | crontab -; }

start_api() { docker update --restart=unless-stopped housekeeping-api; docker start housekeeping-api; }
stop_api() { # stays stopped after a restart of the server too
  docker inspect housekeeping-api >/dev/null 2>&1 || return 0
  docker update --restart=no housekeeping-api; docker stop -t 30 housekeeping-api
  ! api_runs || die "the app did not stop"
}

own() { # the containers' names are shared: practice must never touch production's, nor the other way round
  local c p
  for c in housekeeping-db housekeeping-api housekeeping-caddy; do
    p="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$c" 2>/dev/null || true)"
    [ -z "$p" ] || [ "$p" = "$PROJECT" ] || die "another installation runs on this server; nothing was changed here"
  done
}
case "$CMD" in status | new-key | host-key | trust | authorize | drop-key | prepare) ;; *) own ;; esac

case "$CMD" in
  status) echo "$(mark)$([ -e "$WORK/live" ] && echo -live)$([ -e "$WORK/ready" ] && echo -ready)" >&3 ;;

  # --- the temporary key: made on the sender, allowed on the receiver for receive.sh only, removed at the end
  new-key) rm -f "$WORK/key" "$WORK/key.pub"; ssh-keygen -q -t ed25519 -N '' -C "kodspot-server-move-$PAIR" -f "$WORK/key"; cat "$WORK/key.pub" >&3 ;;
  host-key) cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub >&3 ;;
  trust) echo "$PEER_IP $1 $2" > "$WORK/known_hosts" ;;
  authorize)
    mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys
    { grep -v "kodspot-server-move-$PAIR\$" ~/.ssh/authorized_keys || true
      echo "restrict,from=\"$PEER_IP\",command=\"bash $TOOLS/receive.sh\" $1 $2 kodspot-server-move-$PAIR"; } > "$WORK/authorized_keys"
    cat "$WORK/authorized_keys" > ~/.ssh/authorized_keys; rm -f "$WORK/in/"* ;;
  drop-key)
    rm -f "$WORK/key" "$WORK/key.pub"
    if grep -q "kodspot-server-move-$PAIR\$" ~/.ssh/authorized_keys 2>/dev/null; then
      { grep -v "kodspot-server-move-$PAIR\$" ~/.ssh/authorized_keys || true; } > "$WORK/authorized_keys"; cat "$WORK/authorized_keys" > ~/.ssh/authorized_keys
    fi ;;
  send) # ping | dump | manifest | env | certs, straight to the other server
    to() { ssh -i "$WORK/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$WORK/known_hosts" -o ConnectTimeout=20 -o ServerAliveInterval=15 "${1%%:*}@$PEER_IP" "${1#*:}"; }
    case "$2" in
      ping) [ "$(to "$1:ping" </dev/null)" = ok ] || die "this server cannot reach the other one" ;;
      env) to "$1:put env" < "$APP/.env" ;;
      certs) docker exec housekeeping-caddy tar -C /data --exclude caddy/locks -cf - caddy </dev/null | to "$1:put certs" ;;
      dump | manifest) to "$1:put $2" < "$WORK/$2" ;;
    esac ;;

  # --- the new server
  prepare)
    [ ! -e "$WORK/live" ] || die "this server is live; its data is not replaced"
    [ "$(mark)" != frozen ] || die "this server is in the middle of a way back"
    free_gb "${MIN_FREE_GB:-5}"
    for c in housekeeping-db housekeeping-api housekeeping-caddy; do
      p="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$c" 2>/dev/null || true)"
      [ -n "$p" ] && [ "$p" != "$PROJECT" ] || continue
      [ "$PAIR" = production ] || die "another installation runs on this server; practice never stops it"
      docker compose -p "$p" down </dev/null # containers only: the practice data stays in its volumes
      say "the practice installation was stopped (its data is kept)"
    done
    rm -f "$WORK/ready"; set_mark waiting
    mkdir -p "$APP"; cd "$APP"; git init -q
    git fetch -q --depth 1 "$GIT_URL" "$CODE_SHA"; git checkout -q -f -B main "$CODE_SHA"
    say "code of this release is on the new server" ;;
  configure) # live | trial: the old server's own settings plus what differs here
    if [ -f "$WORK/in/env" ]; then mv "$WORK/in/env" "$WORK/env.old"; fi
    grep -q '^DATA_ENCRYPTION_KEY=.' "$WORK/env.old" || die "the old server's settings did not arrive"
    ai="${VERTEX_AI_ENABLED:-$([ -n "${GOOGLE_SA_KEY:-}" ] && echo true || echo false)}"
    # Off-site backups of the two servers are kept apart (BACKUP_PREFIX).
    { sed -e 's/^BACKUP_PREFIX=.*/BACKUP_PREFIX=oracle/' -e '$a\' "$WORK/env.old" | grep -vE '^(COMPOSE_FILE|DOMAIN|OLD_SERVER_IP|GOOGLE_SA_KEY|VERTEX_AI_ENABLED)='
      printf '%s\n' "COMPOSE_FILE=docker-compose.yml:docker-compose.oracle.yml" "DOMAIN=$DOMAIN" "OLD_SERVER_IP=$PEER_IP" "GOOGLE_SA_KEY=${GOOGLE_SA_KEY:-}" "VERTEX_AI_ENABLED=$ai"
    } > "$WORK/env.live"
    if [ "$1" = live ]; then cat "$WORK/env.live" > "$APP/.env"; else
      # A trial sends no email and no alert, and cannot change a photo. Without a read-only photo key it has none.
      export TRIAL_PHOTO_ID="${TRIAL_PHOTO_ID:-trial-without-photos}" TRIAL_PHOTO_SECRET="${TRIAL_PHOTO_SECRET:-trial-without-photos}"
      # The second photo store's key can only read while AWS is the main store (S3_ENDPOINT is set then).
      main_is_aws=0; if grep -q '^S3_ENDPOINT=.' "$WORK/env.live"; then main_is_aws=1; fi
      awk -v aws="$main_is_aws" '/^(SES|ALERT|SLACK|SMTP|BACKUP)_[A-Z0-9_]*=/ { sub(/=.*/, "="); print; next }
        aws && /^PHOTOS2_/ { print; next }
        /^[A-Z0-9_]*(SECRET_ACCESS_KEY|PHOTOS2_SECRET)=./ { sub(/=.*/, "="); print $0 ENVIRON["TRIAL_PHOTO_SECRET"]; next }
        /^[A-Z0-9_]*KEY_ID=./ { sub(/=.*/, "="); print $0 ENVIRON["TRIAL_PHOTO_ID"]; next }
        { print }' "$WORK/env.live" > "$APP/.env"
    fi
    chmod 600 "$APP/.env" ;;
  build)
    cd "$APP"
    if docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$PROJECT-api" 2>/dev/null | grep -qx "GIT_SHA=$CODE_SHA"; then say "the app is already built"; else
      GIT_SHA="$CODE_SHA" docker compose build api </dev/null; say "the app is built"
    fi
    names; docker compose up -d db </dev/null
    for i in $(seq 1 60); do docker exec housekeeping-db psql -h 127.0.0.1 -U "$DBU" -d postgres -c 'select 1' </dev/null && break; sleep 2; done
    q postgres -c 'select 1'; say "the new database server runs" ;;
  certs-in) cd "$APP"; docker compose run --rm --no-deps -T caddy tar -C /data -xf - < "$WORK/in/certs"; rm -f "$WORK/in/certs"; say "the web certificates were copied" ;;

  # --- both directions
  freeze)
    names
    [ "$(mark)" != handed-over ] || die "this server was handed over already"
    set_mark frozen
    web maintenance; answers 127.0.0.1 /api/health/live 503 || die "the maintenance page does not show"
    stop_api
    q postgres -c "ALTER DATABASE \"$DB\" SET default_transaction_read_only = on"; kick "$DB"
    if out="$(q "$DB" -c 'INSERT INTO public._prisma_migrations SELECT * FROM public._prisma_migrations LIMIT 0' 2>&1)"; then die "the database still accepts changes"; fi
    grep -q 'read-only transaction' <<< "$out" || { echo "$out"; die "could not prove that the database is locked"; }
    say "maintenance page on, app stopped, database locked (a test insert was refused)" ;;
  unfreeze) # back to work on this server, as before the move
    names
    [ "$(mark)" != handed-over ] || die "this server was handed over: use the way back"
    q postgres -c "ALTER DATABASE \"$DB\" RESET default_transaction_read_only"; kick "$DB"
    start_api; healthy || die "THE APP DOES NOT ANSWER on this server"
    web live; rm -f "$MARK"
    answers 127.0.0.1 /api/health/live 200 || die "THE WEB SERVER DOES NOT ANSWER on this server"
    say "this server works again as before" ;;
  dump) # the dump and its description come from one and the same moment, also while the app runs
    names; free_gb "${MIN_FREE_GB:-2}"
    rm -f "$WORK/dump" "$WORK/manifest"
    { echo 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;'
      echo 'SELECT pg_export_snapshot() AS snap \gset'
      echo '\setenv SNAP :snap'
      echo '\! umask 077; rm -f /tmp/move.dump /tmp/move.ok; pg_dump -U "$DBU" -d "$DBN" --snapshot="$SNAP" -Fc -f /tmp/move.dump && touch /tmp/move.ok'
      cat "$TOOLS/manifest.sql"; echo 'COMMIT;'
    } | docker exec -i -e DBU="$DBU" -e DBN="$DB" housekeeping-db psql -U "$DBU" -d "$DB" -v ON_ERROR_STOP=1 -qtAX > "$WORK/manifest.part"
    docker exec housekeeping-db test -f /tmp/move.ok || die "the database dump failed"
    docker exec housekeeping-db cat /tmp/move.dump > "$WORK/dump"
    docker exec housekeeping-db rm -f /tmp/move.dump /tmp/move.ok
    echo "dump|$(sha256sum < "$WORK/dump" | cut -d' ' -f1)" >> "$WORK/manifest.part"; mv "$WORK/manifest.part" "$WORK/manifest"
    say "database dumped: $(grep -c '^table|' "$WORK/manifest") tables" ;;
  restore) # into a fresh database beside the others; nothing is dropped
    names; m="$WORK/in/manifest"
    case "$(mark)" in waiting | handed-over) ;; *) die "this server is in use; nothing was restored" ;; esac
    rm -f "$WORK/ready"
    [ "dump|$(sha256sum < "$WORK/in/dump" | cut -d' ' -f1)" = "$(grep '^dump|' "$m")" ] || die "the dump did not arrive complete"
    of() { grep "^db|$1|" "$m" | cut -d'|' -f3; }
    [ "$(q postgres -c "SELECT 1 FROM pg_database WHERE datname = '${DB}_incoming'")" != 1 ] || { kick "${DB}_incoming"; q postgres -c "ALTER DATABASE \"${DB}_incoming\" RENAME TO \"${DB}_unfinished_$RUN\""; }
    q postgres -c "CREATE DATABASE \"${DB}_incoming\" TEMPLATE template0 ENCODING '$(of encoding)' LC_COLLATE '$(of collate)' LC_CTYPE '$(of ctype)'"
    docker exec -i housekeeping-db pg_restore -U "$DBU" -d "${DB}_incoming" --no-owner --exit-on-error < "$WORK/in/dump"
    docker exec housekeeping-db vacuumdb -U "$DBU" -d "${DB}_incoming" --analyze-only -q
    say "restored into a fresh database" ;;
  compare) # [trial]: everything in the copy against what the other server described
    names; m="$WORK/in/manifest"; skip='^dump\|'
    [ "${1:-}" != trial ] || skip='^(dump|sequence)\|' # a number generator moves on while the old app runs
    { echo 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;'; cat "$TOOLS/manifest.sql"; echo 'COMMIT;'; } | q "${DB}_incoming" > "$WORK/manifest.here"
    grep -vE "$skip" "$m" | LC_ALL=C sort > "$WORK/a"; grep -vE "$skip" "$WORK/manifest.here" | LC_ALL=C sort > "$WORK/b"
    tables="$(grep -c '^table|' "$WORK/a" || true)"; [ "$tables" -gt 0 ] || die "nothing to compare"
    LC_ALL=C comm -3 "$WORK/a" "$WORK/b" | sed 's/^\t//' > "$WORK/differences-$RUN.txt"
    if [ -s "$WORK/differences-$RUN.txt" ]; then
      bad="$({ grep '^table|' "$WORK/differences-$RUN.txt" || true; } | cut -d'|' -f2 | sort -u | wc -l)"
      die "compare: the copy is NOT the same ($bad of $tables tables differ in rows; $(wc -l < "$WORK/differences-$RUN.txt") lines differ in all)"
    fi
    say "compare: PASS, $tables tables are the same (rows, columns, indexes, rules, sorting, settings)" ;;
  decrypt) # new | old: with this server's key, in the image that will run
    names
    if [ "$1" = new ]; then image="$PROJECT-api"; else image="$(docker inspect -f '{{.Image}}' housekeeping-api)"; fi
    chmod 644 "$TOOLS/decrypt-check.js"; grep '^DATA_ENCRYPTION_KEY=' "$APP/.env" > "$WORK/key.env"
    rc=0
    q "${DB}_incoming" -c 'COPY (SELECT v FROM (SELECT "aadharNo" v FROM "Worker" UNION ALL SELECT "bloodGroup" FROM "Worker" UNION ALL SELECT "aadharNo" FROM "User"
      UNION ALL SELECT "bloodGroup" FROM "User" UNION ALL SELECT "aiApiKey" FROM "Organization") s WHERE v IS NOT NULL) TO STDOUT' \
      | docker run --rm -i --network none --env-file "$WORK/key.env" -v "$TOOLS/decrypt-check.js:/tmp/decrypt-check.js:ro" --entrypoint node "$image" /tmp/decrypt-check.js || rc=$?
    rm -f "$WORK/key.env"
    [ "$rc" = 0 ] || die "decrypt check: protected details do NOT open with this server's key"
    say "decrypt check: PASS, every protected detail opens" ;;
  swap) # the checked copy becomes the app's database; the one before is renamed and kept
    names
    case "$(mark)" in waiting | handed-over) ;; *) die "this server is in use; nothing was changed" ;; esac
    stop_api
    rename=""; [ "$(q postgres -c "SELECT 1 FROM pg_database WHERE datname = '$DB'")" != 1 ] || rename="ALTER DATABASE \"$DB\" RENAME TO \"${DB}_before_$RUN\";"
    kick "$DB"; kick "${DB}_incoming"
    q postgres -1 -c "$rename ALTER DATABASE \"${DB}_incoming\" RENAME TO \"$DB\";"
    say "the copy is the app's database now (the one before is kept)" ;;
  start) # new | old
    if [ "$1" = new ]; then cd "$APP"; docker compose up -d --no-build --no-deps --force-recreate api </dev/null; else start_api; fi
    healthy || die "the app did not become ready"
    [ "$1" = new ] || touch "$WORK/ready" # a way back that stops after this goes on from here
    say "the app runs on this server and reaches its database" ;;
  stop) stop_api ;;
  wait-web) web waiting; answers 127.0.0.1 /api/health/live 200 || die "the web server does not answer"; touch "$WORK/ready" ;;
  web) web "$1"; answers 127.0.0.1 /api/health/live "$2" || die "the web server does not answer as expected" ;;
  reach-peer) answers "$PEER_IP" /api/health/live 200 || die "the other server's website cannot be reached from here" ;;
  take-over) # this server is the live one from now on: $1 = web setting
    web "$1"; touch "$WORK/live"; rm -f "$WORK/ready" "$MARK"; cron_on
    answers 127.0.0.1 /api/health/live 200 || die "the web server does not answer" ;;
  retire)
    names; ! api_runs || die "the app still runs here"
    [ "$(q postgres -c "SELECT count(*) FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = '$DB' AND 'default_transaction_read_only=on' = ANY (s.setconfig)")" = 1 ] || die "the database is not locked"
    set_mark handed-over; rm -f "$WORK/live" "$WORK/ready"; cron_off ;;
  *) die "unknown step" ;;
esac

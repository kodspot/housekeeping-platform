#!/usr/bin/env bash
# Moves KodSpot from the old server to the new one, and back. Started by .github/workflows/server-move.yml:
#   bash infrastructure/move/move.sh trial|move|unfreeze|hand-over|way-back
# This machine only gives the orders: the hospital's data goes straight from one server to the other.
#   trial      a copy on the new server, where nothing can be saved; the old server keeps working
#   move       maintenance page, old app and database stopped, everything copied and compared, new app
#              started (still closed for saving). If anything fails, the old server works again by itself.
#   unfreeze   after "move", instead of "hand-over": the old server works again
#   hand-over  the new server is the live one; the old one passes every visitor on to it
#   way-back   after "hand-over": the same move from the new server to the old one, new records included
# Settings (environment): PAIR, DOMAIN, OLD_HOST, OLD_USER, OLD_KEY, OLD_COMPOSE_FILE (optional),
# OLD_APP_NAME, NEW_HOST, NEW_USER, NEW_KEY, NEW_HOST_KEY (known_hosts line), NEW_APP_NAME, CODE_SHA,
# GIT_URL, and optional GOOGLE_SA_KEY, VERTEX_AI_ENABLED, TRIAL_PHOTO_ID, TRIAL_PHOTO_SECRET.
set -Eeuo pipefail
ACTION="${1:?action}"
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN="$(date -u +%Y%m%d%H%M%S)"
TMP="$(mktemp -d)"
case "$PAIR" in production | practice) ;; *) echo "[FAIL] PAIR must be production or practice"; exit 2 ;; esac
for v in DOMAIN OLD_HOST OLD_USER OLD_KEY OLD_APP_NAME NEW_HOST NEW_USER NEW_KEY NEW_HOST_KEY NEW_APP_NAME CODE_SHA GIT_URL; do
  [ -n "${!v:-}" ] || { echo "[FAIL] $v is empty; nothing was touched"; exit 2; }
done

umask 077
printf '%s\n' "$OLD_KEY" > "$TMP/old"; printf '%s\n' "$NEW_KEY" > "$TMP/new"
printf '%s\n' "$NEW_HOST_KEY" > "$TMP/known-new"; : > "$TMP/known-old"
ip_of() { getent ahostsv4 "$1" | awk 'NR == 1 { print $1 }'; }
OLD_IP="$(ip_of "$OLD_HOST")"; NEW_IP="$(ip_of "$NEW_HOST")"
[ -n "$OLD_IP" ] && [ -n "$NEW_IP" ] || { echo "[FAIL] a server's address was not found; nothing was touched"; exit 2; }
if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$OLD_IP"; echo "::add-mask::$NEW_IP"; fi
# One line: the app reads the key as base64 too, and a settings file holds one line per setting.
case "${GOOGLE_SA_KEY:-}" in *'{'*) GOOGLE_SA_KEY="$(printf %s "$GOOGLE_SA_KEY" | base64 -w0)" ;; esac

remote() { # old|new command...
  local side="$1" strict; shift
  if [ "$side" = new ]; then strict=yes; else strict=accept-new; fi
  local host user; if [ "$side" = new ]; then host="$NEW_HOST" user="$NEW_USER"; else host="$OLD_HOST" user="$OLD_USER"; fi
  ssh -i "$TMP/$side" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking="$strict" -o UserKnownHostsFile="$TMP/known-$side" \
    -o LogLevel=ERROR -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=40 "$user@$host" "$@"
}
on() { # old|new step [arguments]: one step of server.sh there
  local side="$1" v; shift
  local APP_NAME="$NEW_APP_NAME" PEER_IP="$OLD_IP" COMPOSE_FILE=""
  if [ "$side" = old ]; then APP_NAME="$OLD_APP_NAME" PEER_IP="$NEW_IP" COMPOSE_FILE="${OLD_COMPOSE_FILE:-}"; fi
  { for v in PAIR APP_NAME DOMAIN PEER_IP RUN; do printf 'export %s=%q\n' "$v" "${!v}"; done
    if [ -n "$COMPOSE_FILE" ]; then printf 'export COMPOSE_FILE=%q\n' "$COMPOSE_FILE"; fi
    if [ "$side" = new ]; then
      for v in CODE_SHA GIT_URL GOOGLE_SA_KEY VERTEX_AI_ENABLED TRIAL_PHOTO_ID TRIAL_PHOTO_SECRET; do printf 'export %s=%q\n' "$v" "${!v:-}"; done
    fi
    printf 'exec bash "$HOME/server-move/$PAIR/tools/server.sh"'; printf ' %q' "$@"; printf ' </dev/null\n'
  } | remote "$side" 'bash -s'
}
step() { # text, command...: with its time
  local text="$1" t=$SECONDS; shift
  echo "--- $text"
  "$@" || { echo "--- failed after $((SECONDS - t)) s: $text"; return 1; }
  echo "    ($((SECONDS - t)) s)"
}
# Visitors' view, from this machine: GET $2 at server address $1 answers $3.
seen() {
  local i c
  for i in $(seq 1 20); do
    c="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 ${4:+-X "$4"} --resolve "app.$DOMAIN:443:$1" "https://app.$DOMAIN$2" || true)"
    [ "$c" = "$3" ] && return 0
    sleep 2
  done
  echo "[FAIL] the website answered $c instead of $3"; return 1
}

tools() {
  local side; for side in old new; do
    tar -C "$HERE" -cf - . | remote "$side" "umask 077; mkdir -p ~/server-move/$PAIR/tools && tar -xf - -C ~/server-move/$PAIR/tools" || return 1
  done
}
keys() { # sender receiver: a key for this run only, which may do nothing but deliver files
  local from="$1" to="$2" pub host user="$NEW_USER"; [ "$to" = new ] || user="$OLD_USER"
  SENDER="$from"; RECEIVER="$to"; RECEIVER_USER="$user"
  pub="$(on "$from" new-key)" && host="$(on "$to" host-key)" || return 1
  [[ "$pub" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+\ kodspot-server-move-$PAIR$ && "$host" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+$ ]] || { echo "[FAIL] the temporary key could not be made"; return 1; }
  # shellcheck disable=SC2086 # two words each
  on "$to" authorize ${pub% *} || return 1
  # shellcheck disable=SC2086
  on "$from" trust $host || return 1
  on "$from" send "$user" ping
}
copy() { # sends the dump and its description
  on "$SENDER" send "$RECEIVER_USER" dump && on "$SENDER" send "$RECEIVER_USER" manifest
}

# Undoing. Before the hand-over the old server works again (and the copy stops, so that nothing is sent twice).
old_again() { on old unfreeze && { on new stop || true; }; }
new_again() { on old stop; on new unfreeze; }

SENDER=""; UNDO=""
finish() {
  local rc=$? i
  trap - EXIT; trap '' TERM INT HUP; set +e
  if [ "$rc" != 0 ] && [ -n "$UNDO" ]; then
    echo; echo "--- something failed: undoing"
    for i in 1 2 3 4 5; do $UNDO && { UNDO=""; break; }; sleep 10; done
    if [ -n "$UNDO" ]; then echo "[FAIL] UNDOING FAILED TOO: VISITORS MAY SEE NO WEBSITE. Look at the two servers now."; fi
  fi
  if [ -n "$SENDER" ]; then on "$SENDER" drop-key; on "$RECEIVER" drop-key; fi
  rm -rf "$TMP"
  if [ "$rc" = 0 ]; then echo; echo "MOVE_RESULT=success action=$ACTION pair=$PAIR time=${SECONDS}s"; else echo; echo "MOVE_RESULT=failed action=$ACTION pair=$PAIR"; fi
  exit "$rc"
}
trap finish EXIT
# A cancelled run is a failed one: without these, bash would report success or go on with the next step.
trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP

build_new() { # everything that needs no stop of the old server
  step "temporary key" keys old new
  step "new server: code" on new prepare
  step "settings, straight from the old server" on old send "$NEW_USER" env
  step "new server: settings ($1)" on new configure "$1"
  step "new server: build the app, start the database server" on new build
  step "web certificates" on old send "$NEW_USER" certs
  step "new server: web certificates" on new certs-in
}
data_to_new() { # trial|final
  step "old server: dump" on old dump
  step "straight to the new server" copy
  step "new server: restore" on new restore
  # shellcheck disable=SC2046
  step "new server: compare with the old one" on new compare $([ "$1" = final ] || echo trial)
  step "new server: protected details" on new decrypt new
  step "new server: use this copy" on new swap
  step "new server: start the app" on new start new
  step "new server: website (closed for saving)" on new wait-web
  step "website seen from outside" seen "$NEW_IP" /api/health/live 200
  step "saving is refused there" seen "$NEW_IP" /api/health/live 503 POST
}

step "tools on both servers" tools
OLD_STATE="$(on old status)"; NEW_STATE="$(on new status)"
echo "old server: $OLD_STATE, new server: $NEW_STATE"
refuse() { echo "[FAIL] $1; nothing was changed"; exit 1; }

case "$ACTION" in
  trial)
    case "$OLD_STATE" in active*) ;; *) refuse "the old server is not the working one" ;; esac
    build_new trial
    data_to_new trial
    echo "The trial copy runs on the new server. The old server was not stopped." ;;

  move)
    case "$OLD_STATE" in active* | frozen*) ;; *) refuse "the old server was handed over already" ;; esac
    # Already stopped by an earlier move: then a failed preparation must bring the old server back too.
    case "$OLD_STATE" in frozen*) UNDO="old_again" ;; esac
    build_new live
    # From here on any failure puts the old server back to work.
    UNDO="old_again"
    step "old server: maintenance page, stop, lock" on old freeze
    data_to_new final
    UNDO=""
    echo "Everything was copied and is the same. The old server still shows the maintenance page."
    echo "Next: 'hand-over' (the new server goes live) or 'unfreeze' (the old one works again)." ;;

  unfreeze)
    case "$OLD_STATE" in active*) refuse "the old server is working" ;; esac
    step "old server: work again" old_again ;;

  hand-over)
    case "$OLD_STATE/$NEW_STATE" in frozen*/waiting-ready | handed-over*/waiting-ready | handed-over*/waiting-live* | handed-over*/active-live) ;; *) refuse "first run 'move'" ;; esac
    step "old server can reach the new website" on old reach-peer
    step "old server: retired (deploys and schedules off)" on old retire
    UNDO="on old web maintenance 503" # never unlocked again: the new server may have new records
    step "new server: live" on new take-over live
    step "old server: pass every visitor on" on old web forward 200
    # The app on the old server is stopped (checked by 'retired'), so this answer comes from the new one.
    step "a visitor of the old address is answered by the new server" seen "$OLD_IP" /api/health/live 200
    UNDO=""
    echo "The new server is live. Next: DNS to the new server, PROD_SERVER=oracle, one deploy." ;;

  way-back)
    resume=""
    case "$OLD_STATE/$NEW_STATE" in
      handed-over*/active-live | handed-over*/frozen-live) ;;
      # An earlier way back stopped after the new server was closed: everything is on the old one already.
      handed-over-ready/handed-over | handed-over-live*/handed-over | active-live/handed-over) resume=1 ;;
      *) refuse "the new server is not the live one (before 'hand-over' use 'unfreeze')" ;;
    esac
    if [ -z "$resume" ]; then
    step "temporary key" keys new old
    UNDO="new_again"
    step "new server: maintenance page, stop, lock" on new freeze
    step "new server: dump" on new dump
    step "straight to the old server" copy
    step "web certificates" on new send "$OLD_USER" certs
    step "old server: web certificates" on old certs-in
    step "old server: restore" on old restore
    step "old server: compare with the new one" on old compare
    step "old server: protected details" on old decrypt old
    step "old server: use this copy" on old swap
    step "old server: start the app" on old start old
    fi
    step "new server: retired" on new retire
    UNDO="on new web maintenance 503" # never unlocked again: the old server may have new records
    step "old server: live" on old take-over live-behind
    step "new server: pass every visitor on" on new web forward 200
    step "a visitor of the new address is answered by the old server" seen "$NEW_IP" /api/health/live 200
    UNDO=""
    echo "The old server is live again, with the records made on the new one. Next: DNS back, PROD_SERVER=google." ;;
  *) refuse "unknown action" ;;
esac

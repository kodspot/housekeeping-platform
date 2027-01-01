#!/usr/bin/env bash
# The only thing the move's temporary SSH key may do on the receiving server (forced command in
# authorized_keys, added by server.sh authorize): store one of four named files.
set -euo pipefail
umask 077
IN="$(cd "$(dirname "$0")/.." && pwd)/in"
case "${SSH_ORIGINAL_COMMAND:-}" in
  ping) echo ok ;;
  'put dump' | 'put manifest' | 'put env' | 'put certs')
    f="$IN/${SSH_ORIGINAL_COMMAND#put }"
    mkdir -p "$IN"; cat > "$f.part"; mv "$f.part" "$f" ;;
  *) echo "not allowed" >&2; exit 1 ;;
esac

#!/usr/bin/env bash
# The GitHub runner's side of .github/workflows/photo-store.yml: checks the settings, sends the
# scripts to the server and starts infrastructure/photo-store.sh there. Photos never pass through here.
set -euo pipefail
cd "$(dirname "$0")/.."
. infrastructure/store-settings.sh
case "$ACTION" in copy|verify|switch|backup-check) ;; *) echo "::error::unknown action"; exit 1 ;; esac

# After the server move (variable PROD_SERVER=oracle) production is the new server: its key is pinned.
HOST_CHECK=accept-new
if [ "$SERVER" = production ] && [ "${PROD_SERVER:-}" = oracle ]; then
  missing="$(missing_of ORACLE_HOST ORACLE_SSH_PRIVATE_KEY ORACLE_HOST_KEY)"
  [ -z "$missing" ] || { echo "::error::production is on the new server but these secrets are empty:$missing. Nothing was changed."; exit 1; }
  SSH_HOST="$ORACLE_HOST" SSH_USERNAME=ubuntu SSH_PRIVATE_KEY="$ORACLE_SSH_PRIVATE_KEY" HOST_CHECK=yes
fi

mkdir -p ~/.ssh && chmod 700 ~/.ssh
printf '%s\n' "$SSH_PRIVATE_KEY" > ~/.ssh/id_deploy && chmod 600 ~/.ssh/id_deploy
if [ "$HOST_CHECK" = yes ]; then printf '%s\n' "$ORACLE_HOST_KEY" > ~/.ssh/known_hosts
else ssh-keyscan -T 10 -H "$SSH_HOST" >> ~/.ssh/known_hosts 2>/dev/null || true; fi
on_server() {
  ssh -i ~/.ssh/id_deploy -o StrictHostKeyChecking="$HOST_CHECK" -o ServerAliveInterval=30 -o ServerAliveCountMax=120 \
    -o ConnectTimeout=30 "$SSH_USERNAME@$SSH_HOST" "$1"
}

tar czf - infrastructure apps/api/scripts | on_server 'umask 077; rm -rf ~/.photo-store && mkdir ~/.photo-store && tar xzf - -C ~/.photo-store'
out="$(mktemp)"
{
  for v in SERVER ACTION DIRECTION S3_ENDPOINT S3_REGION R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET_NAME \
    PHOTOS2_ENDPOINT PHOTOS2_REGION PHOTOS2_BUCKET PHOTOS2_KEY_ID PHOTOS2_SECRET \
    CLOUDFLARE_WRITE_KEY_ID CLOUDFLARE_WRITE_SECRET; do
    printf 'export %s=%q\n' "$v" "${!v-}"
  done
  echo 'bash ~/.photo-store/infrastructure/photo-store.sh </dev/null'
} | on_server 'bash -s' | tee "$out"
grep -qx 'PHOTO_STORE=done' "$out" || { echo "::error::the server did not report success"; exit 1; }

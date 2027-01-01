#!/usr/bin/env bash
# The photo store's choice and switch without any server: store-settings.sh, run-photo-store.sh and
# photo-store.sh with fake ssh and docker; also the runner side of both deploy workflows.
#   bash infrastructure/test-photo-store.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
FAILS=0
check() { local d="$1"; shift; if "$@"; then echo "  ok   - $d"; else echo "  FAIL - $d"; FAILS=$((FAILS + 1)); fi; }
has() { grep -qF -- "$2" "$W/$1"; }
hasnt() { ! grep -qF -- "$2" "$W/$1"; }

mkdir -p "$W/shims"
cat > "$W/shims/ssh" <<'S'
#!/usr/bin/env bash
echo "ssh" >> "$CALLS"
if [ -n "${FAKE_SSH_ONLY:-}" ]; then cat > "$SENT"; echo "DEPLOY_RESULT=success sha=abc"; exit 0; fi
HOME="$SERVER_HOME" bash -c "${!#}"
S
printf '#!/usr/bin/env bash\nexit 0\n' | tee "$W/shims/ssh-keyscan" > "$W/shims/sleep"
# Remembers which photo settings each app container was started with: Compose prefers exported values to .env.
cat > "$W/shims/docker" <<'S'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
case "$*" in
  "compose run"*)
    cat > "$SENT"; echo "main=$R2_BUCKET_NAME second=$PHOTOS2_BUCKET to_key=$COPY_TO_KEY_ID" >> "$CALLS"
    echo "missing uploads/some-hospital/1.webp" >&2
    [ "${STORE_FAIL:-0}" = 1 ] && { echo "RESULT: problem"; exit 1; }; echo "RESULT: ok" ;;
  "compose up"*)
    b="${R2_BUCKET_NAME-$(grep ^R2_BUCKET_NAME= .env | cut -d= -f2)}"; echo "started with $b" >> "$CALLS"; echo "$b" > "$CALLS.now" ;;
  "compose exec -T api wget"*) [ "$(cat "$CALLS.now")" = "${BROKEN_WITH:-none}" ] && exit 1; echo '{"status":"ok"}' ;;
  "compose exec -T api grep"*) [ "${OLD_APP:-0}" = 0 ] ;;
  "inspect --format {{.Image}} housekeeping-api") echo sha256:running ;;
esac
S
chmod +x "$W/shims/"*

CF=(R2_ACCOUNT_ID=acc R2_ACCESS_KEY_ID=cf-key R2_SECRET_ACCESS_KEY=cf-secret R2_BUCKET_NAME=cf-bucket R2_READ_KEY_ID=cf-read R2_READ_SECRET=cf-read-secret)
AWS=(AWS_PHOTOS_KEY_ID=aws-key AWS_PHOTOS_SECRET=aws-secret AWS_PHOTOS_BUCKET=aws-bucket)
BK=(AWS_BACKUP_KEY_ID=b-key AWS_BACKUP_SECRET=b-secret AWS_BACKUP_BUCKET=b-bucket BACKUP_PASSWORD=Long_password-1)
settings() { # out-file, env...
  local out="$1"; shift
  env -i PATH="$PATH" "$@" bash -c '. "$1"; env | grep -E "^(S3_|R2_(ACCESS|SECRET|BUCKET)|PHOTOS2_|BACKUP_)" | sort > "$2.env"' _ "$ROOT/infrastructure/store-settings.sh" "$W/$out" > "$W/$out" 2>&1; RC=$?
}

echo "1. no AWS secrets: exactly the settings of today"
settings plain "${CF[@]}"
check "exit 0" [ "$RC" = 0 ]
check "Cloudflare values unchanged" [ "$(grep ^R2_ "$W/plain.env" | grep -v READ | tr '\n' ' ')" = "R2_ACCESS_KEY_ID=cf-key R2_BUCKET_NAME=cf-bucket R2_SECRET_ACCESS_KEY=cf-secret " ]
check "everything new is empty" bash -c "! grep -E '^(S3_|PHOTOS2_|BACKUP_)' '$W/plain.env' | grep -qE '=.'"
check "says the off-site backup is off" has plain 'Off-site backup: OFF'
echo "2. AWS secrets, main store still Cloudflare"
settings cf "${CF[@]}" "${AWS[@]}" "${BK[@]}" PHOTOS_MAIN=cloudflare
check "main is Cloudflare" has cf.env 'R2_BUCKET_NAME=cf-bucket'; check "no endpoint for the main store" grep -qx 'S3_ENDPOINT=' "$W/cf.env"
check "second is AWS" has cf.env 'PHOTOS2_BUCKET=aws-bucket'; check "backup on" has cf.env 'BACKUP_S3_BUCKET=b-bucket'
echo "3. PHOTOS_MAIN=aws"
settings aws "${CF[@]}" "${AWS[@]}" PHOTOS_MAIN=aws
check "main is AWS" bash -c "grep -qx 'R2_BUCKET_NAME=aws-bucket' '$W/aws.env' && grep -qx 'R2_ACCESS_KEY_ID=aws-key' '$W/aws.env' && grep -qx 'S3_ENDPOINT=https://s3.ap-south-1.amazonaws.com' '$W/aws.env' && grep -qx 'S3_REGION=ap-south-1' '$W/aws.env'"
check "second is Cloudflare with the read key" bash -c "grep -qx 'PHOTOS2_BUCKET=cf-bucket' '$W/aws.env' && grep -qx 'PHOTOS2_KEY_ID=cf-read' '$W/aws.env' && grep -qx 'PHOTOS2_ENDPOINT=https://acc.r2.cloudflarestorage.com' '$W/aws.env'"
check "no value is printed" bash -c "! grep -qE 'key|secret|bucket' '$W/aws' || ! grep -qE 'aws-(key|secret|bucket)|cf-' '$W/aws'"
for v in AWS_PHOTOS_KEY_ID AWS_PHOTOS_SECRET AWS_PHOTOS_BUCKET R2_READ_KEY_ID R2_READ_SECRET; do
  settings miss "${CF[@]}" "${AWS[@]}" PHOTOS_MAIN=aws "$v="
  check "$v empty: stops and names it" bash -c "[ $RC != 0 ] && grep -q '$v' '$W/miss'"
done
settings badpw "${CF[@]}" "${BK[@]}" 'BACKUP_PASSWORD=a$b c'
check "a backup password that .env would change is refused" [ "$RC" != 0 ]

echo "4. the deploy workflows stop before the server when AWS is chosen and a secret is missing"
for wf in deploy.yml deploy-dev.yml; do
  awk '/- name: Deploy to .* via native SSH/{s=1} s && /^        run: \|/{f=1; next} f && /^      - name:/{exit} f' "$ROOT/.github/workflows/$wf" | sed 's/^          //' > "$W/runner.sh"
  runner() { : > "$W/calls"; : > "$W/sent"; mkdir -p "$W/rhome"
    (cd "$ROOT" && env -i PATH="$W/shims:$PATH" HOME="$W/rhome" RUNNER_TEMP="$W" CALLS="$W/calls" SENT="$W/sent" FAKE_SSH_ONLY=1 DEPLOY_SHA=abc \
      GCP_HOST=h GCP_USERNAME=u GCP_SSH_PRIVATE_KEY=k DEV_HOST=h DEV_USERNAME=u DEV_SSH_PRIVATE_KEY=k BACKUP_PREFIX=test PROD_SERVER= "$@" bash "$W/runner.sh") > "$W/runner.out" 2>&1; RC=$?; }
  runner "${CF[@]}" "${AWS[@]}" PHOTOS_MAIN=aws AWS_PHOTOS_SECRET=
  check "$wf: fails" [ "$RC" != 0 ]; check "$wf: the server is not touched" [ ! -s "$W/calls" ]
  runner "${CF[@]}" "${AWS[@]}" "${BK[@]}" PHOTOS_MAIN=aws
  check "$wf: with all secrets the server gets the AWS settings" bash -c "[ $RC = 0 ] && grep -qx 'export R2_BUCKET_NAME=aws-bucket' '$W/sent' && grep -qx 'export PHOTOS2_BUCKET=cf-bucket' '$W/sent' && grep -qx 'export BACKUP_S3_BUCKET=b-bucket' '$W/sent' && grep -qx 'export BACKUP_PREFIX=test' '$W/sent'"
  for v in S3_ENDPOINT S3_REGION PHOTOS2_ENDPOINT PHOTOS2_REGION PHOTOS2_BUCKET PHOTOS2_KEY_ID PHOTOS2_SECRET BACKUP_S3_BUCKET BACKUP_S3_KEY_ID BACKUP_S3_SECRET BACKUP_PASSWORD BACKUP_PREFIX; do
    grep -qx "$v=\${$v}" "$W/runner.sh" && grep -q "^export $v=" "$W/sent" || { echo "  FAIL - $wf: $v does not reach .env"; FAILS=$((FAILS + 1)); }
  done
done

photo() { # name, env...: run-photo-store.sh as the workflow starts it; the fake ssh runs the server side here
  local name="$1"; shift
  mkdir -p "$W/$name-rhome" "$W/$name-home/housekeeping-platform"
  printf 'NODE_ENV=production\nR2_ACCOUNT_ID=acc\nR2_ACCESS_KEY_ID=cf-key\nR2_SECRET_ACCESS_KEY=cf-secret\nR2_BUCKET_NAME=cf-bucket\nAPP_URL=https://app.example\n' > "$W/$name-home/housekeeping-platform/.env"
  cp "$W/$name-home/housekeeping-platform/.env" "$W/$name.before"; : > "$W/$name.calls"; echo cf-bucket > "$W/$name.calls.now"
  env -i PATH="$W/shims:$PATH" HOME="$W/$name-rhome" SERVER_HOME="$W/$name-home" CALLS="$W/$name.calls" SENT="$W/$name.sent" \
    SERVER=production SSH_HOST=h SSH_USERNAME=u SSH_PRIVATE_KEY=k "${CF[@]}" "${AWS[@]}" "$@" bash "$ROOT/infrastructure/run-photo-store.sh" > "$W/$name" 2>&1; RC=$?
}

echo "4b. after the server move: the workflow goes to the new server, with its pinned key; the old one is refused"
photo moved ACTION=verify PHOTOS_MAIN=aws PROD_SERVER=oracle ORACLE_HOST=new.example ORACLE_SSH_PRIVATE_KEY=nk ORACLE_HOST_KEY='new.example ssh-ed25519 PINNED'
check "only the pinned key is trusted" grep -qx 'new.example ssh-ed25519 PINNED' "$W/moved-rhome/.ssh/known_hosts"
check "the new server's own sign-in key" grep -qx nk "$W/moved-rhome/.ssh/id_deploy"
photo nokey ACTION=verify PHOTOS_MAIN=aws PROD_SERVER=oracle ORACLE_HOST=new.example ORACLE_SSH_PRIVATE_KEY=nk
check "no pinned key: stops before any server" bash -c "[ $RC != 0 ] && grep -q ORACLE_HOST_KEY '$W/nokey' && [ ! -s '$W/nokey.calls' ]"
mkdir -p "$W/retired-home"; touch "$W/retired-home/housekeeping-platform-RETIRED"
photo retired ACTION=switch PHOTOS_MAIN=aws
check "a retired server is refused" bash -c "[ $RC != 0 ] && grep -qi retired '$W/retired' && cmp -s '$W/retired.before' '$W/retired-home/housekeeping-platform/.env'"

echo "5. switch to AWS"
photo switch ACTION=switch PHOTOS_MAIN=aws
check "exit 0" [ "$RC" = 0 ]
check "the settings are in .env, once" bash -c "[ \"\$(grep -c ^R2_BUCKET_NAME= '$W/switch-home/housekeeping-platform/.env')\" = 1 ] && grep -qx R2_BUCKET_NAME=aws-bucket '$W/switch-home/housekeeping-platform/.env' && grep -qx PHOTOS2_BUCKET=cf-bucket '$W/switch-home/housekeeping-platform/.env'"
check "all other lines stay" bash -c "grep -qx NODE_ENV=production '$W/switch-home/housekeeping-platform/.env' && grep -qx APP_URL=https://app.example '$W/switch-home/housekeeping-platform/.env' && grep -qx R2_ACCOUNT_ID=acc '$W/switch-home/housekeeping-platform/.env'"
check "the stores are tested before the app is touched" bash -c "[ \"\$(grep -n 'compose run' '$W/switch.calls' | head -1 | cut -d: -f1)\" -lt \"\$(grep -n 'compose up' '$W/switch.calls' | head -1 | cut -d: -f1)\" ]"
check "only the app, no build" has switch.calls 'docker compose up -d --no-build --no-deps --force-recreate api'
check "the running image is used" has switch.calls 'docker tag sha256:running housekeeping-platform-api:latest'
check "no value, no photo name in the output" bash -c "! grep -qE 'aws-(key|secret|bucket)|cf-(key|secret|bucket|read)|some-hospital' '$W/switch'"
check "no value on a command line" bash -c "! grep -E '^docker' '$W/switch.calls' | grep -qE 'aws-|cf-'"

echo "6. the app is not ready with the new settings: the ones before come back"
photo undo ACTION=switch PHOTOS_MAIN=aws BROKEN_WITH=aws-bucket
check "reports failure" [ "$RC" != 0 ]; check ".env is as before" bash -c "diff '$W/undo.before' '$W/undo-home/housekeeping-platform/.env'"
check "the app was started again with the settings before" [ "$(tail -n 1 <(grep '^started' "$W/undo.calls"))" = "started with cf-bucket" ]
check "says so" has undo 'the app runs again with the settings before'

echo "7. the store test fails, or the running version cannot use AWS: nothing is changed"
photo refused ACTION=switch PHOTOS_MAIN=aws STORE_FAIL=1
check "fails, .env and app untouched" bash -c "[ $RC != 0 ] && diff '$W/refused.before' '$W/refused-home/housekeeping-platform/.env' && ! grep -q 'compose up' '$W/refused.calls'"
photo old ACTION=switch PHOTOS_MAIN=aws OLD_APP=1
check "old version: fails, untouched" bash -c "[ $RC != 0 ] && diff '$W/old.before' '$W/old-home/housekeeping-platform/.env' && ! grep -q 'compose up' '$W/old.calls'"

echo "8. copy and verify go the right way, whichever store is the main one"
photo copy1 ACTION=copy DIRECTION=cloudflare-to-aws
check "before the switch: main to second" bash -c "[ $RC = 0 ] && grep -q -- '- copy --from main --to second' '$W/copy1.calls' && grep -q 'main=cf-bucket second=aws-bucket' '$W/copy1.calls'"
check "the script is sent, the app is not touched" bash -c "grep -q 'never overwrites' '$W/copy1.sent' && ! grep -q 'compose up' '$W/copy1.calls'"
photo copy2 ACTION=copy DIRECTION=cloudflare-to-aws PHOTOS_MAIN=aws
check "after the switch: second to main" bash -c "grep -q -- '- copy --from second --to main' '$W/copy2.calls' && grep -q 'main=aws-bucket second=cf-bucket' '$W/copy2.calls'"
photo back ACTION=copy DIRECTION=aws-to-cloudflare PHOTOS_MAIN=aws
check "back to Cloudflare: main to second, with the key that may write" bash -c "grep -q -- '- copy --from main --to second' '$W/back.calls' && grep -q 'to_key=cf-key' '$W/back.calls'"
photo bad ACTION=verify STORE_FAIL=1
check "a difference fails the run; names only on the server" bash -c "[ $RC != 0 ] && ! grep -q some-hospital '$W/bad' && grep -q some-hospital '$W/bad-home/photo-store-details.txt'"
photo unknown ACTION=delete
check "an unknown action never reaches the server" bash -c "[ $RC != 0 ] && [ ! -s '$W/unknown.calls' ]"

echo "9. a push can never reach production"
PROD="$(awk '/^  production:/{f=1} f' "$ROOT/.github/workflows/photo-store.yml")"; DEV="$(awk '/^  dev:/{f=1} /^  production:/{f=0} f' "$ROOT/.github/workflows/photo-store.yml")"
check "the production job needs a run by hand on main" bash -c "grep -q \"github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'\" <<< \"\$1\"" _ "$PROD"
check "the dev job holds no secret of production" bash -c "! grep -qE 'secrets\.(GCP_|AWS_PHOTOS_|AWS_BACKUP_|R2_(ACCESS|SECRET|BUCKET|READ)|DB_|DATABASE)' <<< \"\$1\"" _ "$DEV"

echo "10. the practice action comes from the commit's first line"
awk '/- name: Read the action/{s=1} s && /^        run: \|/{f=1; next} f && /^      - name:/{exit} f' "$ROOT/.github/workflows/photo-store.yml" | sed 's/^          //' > "$W/read.sh"
practice() { : > "$W/genv"; (cd "$ROOT" && env -i PATH="$PATH" EVENT=push MESSAGE="$1" GITHUB_ENV="$W/genv" bash -e "$W/read.sh") >/dev/null 2>&1; RC=$?; }
practice $'copy back\n\nmore text'
check "copy back" bash -c "grep -qx ACTION=copy '$W/genv' && grep -qx DIRECTION=aws-to-cloudflare '$W/genv'"
check "the dev server's settings are found" bash -c "grep -qE '^SSH_HOST=.+' '$W/genv' && grep -qE '^SSH_USERNAME=.+' '$W/genv' && grep -qE '^R2_BUCKET_NAME=.+' '$W/genv'"
practice 'something else'; check "any other commit text stops" bash -c "[ $RC != 0 ] && [ ! -s '$W/genv' ]"

if [ "$FAILS" -gt 0 ]; then echo "$FAILS check(s) failed"; for f in switch undo refused copy1 runner.out; do echo "--- $f"; cat "$W/$f"; done; exit 1; fi
echo "all photo-store checks passed"

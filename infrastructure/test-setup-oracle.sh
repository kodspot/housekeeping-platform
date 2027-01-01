#!/usr/bin/env bash
# The parts of infrastructure/setup-oracle.sh and docker-compose.oracle.yml that can be proven without an
# Oracle server: the firewall file's edit, and the settings Compose makes of both files.
#   bash infrastructure/test-setup-oracle.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1 COMPOSE_PATH_SEPARATOR=:
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT; FAILS=0
check() { local d="$1"; shift; if "$@"; then echo "  ok   - $d"; else echo "  FAIL - $d"; FAILS=$((FAILS + 1)); fi; }

echo "1. the web ports are opened in the file Oracle's Ubuntu image ships"
cat > "$W/rules.v4" <<'R'
*filter
:INPUT ACCEPT [0:0]
:FORWARD ACCEPT [0:0]
:OUTPUT ACCEPT [463:49013]
:InstanceServices - [0:0]
-A INPUT -m state --state RELATED,ESTABLISHED -j ACCEPT
-A INPUT -p icmp -j ACCEPT
-A INPUT -i lo -j ACCEPT
-A INPUT -p udp --sport 123 -j ACCEPT
-A INPUT -p tcp -m state --state NEW -m tcp --dport 22 -j ACCEPT
-A INPUT -j REJECT --reject-with icmp-host-prohibited
-A FORWARD -j REJECT --reject-with icmp-host-prohibited
-A OUTPUT -d 169.254.0.0/16 -j InstanceServices
-A InstanceServices -d 169.254.0.2/32 -p tcp -m owner --uid-owner 0 -m tcp --dport 3260 -m comment --comment "See the Oracle-Provided Images section in the Oracle Cloud Infrastructure documentation for security impact of modifying or removing this rule" -j ACCEPT
COMMIT
R
cp "$W/rules.v4" "$W/before"
bash "$ROOT/infrastructure/setup-oracle.sh" rules "$W/rules.v4"; cp "$W/rules.v4" "$W/once"
check "three lines more, none less" bash -c "[ \$(diff '$W/before' '$W/once' | grep -c '^>') = 3 ] && ! diff '$W/before' '$W/once' | grep -q '^<'"
check "all of them before the line that refuses the rest" bash -c "sed '/^-A INPUT -j REJECT/,\$d' '$W/once' | grep -cE -- '-p (tcp|udp) .*--dport (80|443) -j ACCEPT' | grep -qx 3"
bash "$ROOT/infrastructure/setup-oracle.sh" rules "$W/rules.v4"
check "a second run changes nothing" cmp -s "$W/once" "$W/rules.v4"
if [ -n "${CI:-}" ]; then check "iptables can read the file" sudo iptables-restore --test "$W/rules.v4"; fi
echo ':INPUT ACCEPT' > "$W/other"; check "an unknown file is left alone" bash -c "! bash '$ROOT/infrastructure/setup-oracle.sh' rules '$W/other' >/dev/null && [ \$(wc -l < '$W/other') = 1 ]"

echo "2. both compose files together"
for d in housekeeping-platform kodspot-practice; do
  mkdir -p "$W/$d"; cp "$ROOT"/docker-compose*.yml "$W/$d/"
  printf '%s\n' COMPOSE_FILE=docker-compose.yml:docker-compose.oracle.yml DB_USER=u DB_PASSWORD=p DB_NAME=n GOOGLE_SA_KEY=e30= VERTEX_AI_ENABLED=false OLD_SERVER_IP=192.0.2.1 > "$W/$d/.env"
  (cd "$W/$d" && docker compose config --format json 2>/dev/null) > "$W/$d.json"
done
j() { node -e 'const c = JSON.parse(require("fs").readFileSync(0)); process.exit(eval(process.argv[1]) ? 0 : 1)' "$1" < "$W/$2.json"; }
check "memory: app 1500 MB, database 2 GB, web 200 MB" j '+c.services.api.deploy.resources.limits.memory === 1500 * 2 ** 20 && +c.services.db.deploy.resources.limits.memory === 2 ** 31 && +c.services.caddy.deploy.resources.limits.memory === 200 * 2 ** 20' housekeeping-platform
check "logs are bounded for all three" j 'Object.values(c.services).every(s => s.logging.options["max-size"])' housekeeping-platform
check "AI key and switch reach the app, the old server's address the web server" j 'c.services.api.environment.GOOGLE_SA_KEY === "e30=" && c.services.api.environment.VERTEX_AI_ENABLED === "false" && c.services.caddy.environment.OLD_SERVER_IP === "192.0.2.1"' housekeeping-platform
check "practice has its own volumes" bash -c "grep -q '\"name\": *\"kodspot-practice_postgres-data\"' '$W/kodspot-practice.json' && grep -q '\"name\": *\"housekeeping-platform_postgres-data\"' '$W/housekeeping-platform.json'"
[ "$FAILS" = 0 ] && echo "all setup-oracle checks passed" || { echo "$FAILS check(s) failed"; exit 1; }

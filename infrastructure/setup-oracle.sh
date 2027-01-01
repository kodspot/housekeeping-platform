#!/usr/bin/env bash
# Prepares a fresh Oracle Cloud Ubuntu 24.04 server (ARM) for KodSpot. Run as the user ubuntu; can be run again:
#   bash setup-oracle.sh
# Oracle's image has its own firewall file (/etc/iptables/rules.v4). Never use ufw here (it can cut the
# server off its disk), and never `netfilter-persistent save` (it would store Docker's own rules).
# Also needed once in Oracle's console: the network's security list must allow TCP 80, TCP 443, UDP 443.
set -euo pipefail

OPEN=("-p tcp -m state --state NEW -m tcp --dport 80" "-p tcp -m state --state NEW -m tcp --dport 443" "-p udp -m state --state NEW -m udp --dport 443")

add_rules() { # puts the missing ACCEPT lines before the first INPUT REJECT of the file $1
  local f="$1" r
  grep -q '^-A INPUT .*REJECT' "$f" || { echo "[FAIL] $f has no INPUT REJECT line: not the file Oracle ships, look at it by hand"; return 1; }
  for r in "${OPEN[@]}"; do
    grep -qxF -- "-A INPUT $r -j ACCEPT" "$f" && continue
    awk -v line="-A INPUT $r -j ACCEPT" '!done && /^-A INPUT .*REJECT/ { print line; done = 1 } { print }' "$f" > "$f.new"
    cat "$f.new" > "$f"; rm -f "$f.new"
  done
}
if [ "${1:-}" = rules ]; then add_rules "$2"; exit; fi # for the test

[ "$(id -u)" != 0 ] || { echo "Run this as the user ubuntu, not as root"; exit 1; }
. /etc/os-release; [ "$ID $VERSION_ID" = "ubuntu 24.04" ] || { echo "[FAIL] this is not Ubuntu 24.04"; exit 1; }
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
APT=(sudo -E apt-get -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold)

echo "1. updates, now and every night (security)"
sudo cloud-init status --wait >/dev/null || true # the image's own first start also installs things
for i in 1 2 3 4 5 6; do "${APT[@]}" update && break; [ "$i" != 6 ] || exit 1; sleep 20; done # the list has a lock without a time-out
"${APT[@]}" upgrade
"${APT[@]}" install ca-certificates curl git cron unattended-upgrades
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' | sudo tee /etc/apt/apt.conf.d/20auto-upgrades >/dev/null

echo "2. firewall: web ports"
RULES=/etc/iptables/rules.v4
[ -e "$RULES.before-kodspot" ] || sudo cp -p "$RULES" "$RULES.before-kodspot"
sudo bash "$0" rules "$RULES"
sudo iptables-restore --test "$RULES"
# The running firewall gets the same rules one by one: loading the whole file would remove Docker's.
for r in "${OPEN[@]}"; do
  # shellcheck disable=SC2086 # several words each
  sudo iptables -C INPUT $r -j ACCEPT 2>/dev/null && continue
  n="$(sudo iptables -L INPUT --line-numbers -n | awk '$2 == "REJECT" { print $1; exit }')"
  # shellcheck disable=SC2086
  sudo iptables -I INPUT ${n:-1} $r -j ACCEPT
done
sudo systemctl is-enabled -q netfilter-persistent || sudo systemctl enable netfilter-persistent # loads the file at every start

echo "3. Docker from its own repository"
if ! docker compose version >/dev/null 2>&1; then
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  "${APT[@]}" update
  "${APT[@]}" install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"

echo "4. 2 GB swap"
if [ ! -e /swapfile ]; then
  sudo fallocate -l 2G /swapfile; sudo chmod 600 /swapfile; sudo mkswap /swapfile
fi
swapon --show=NAME --noheadings | grep -qx /swapfile || sudo swapon /swapfile
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/90-kodspot.conf >/dev/null; sudo sysctl -q -p /etc/sysctl.d/90-kodspot.conf

echo "5. clock: UTC, set from the network"
sudo timedatectl set-timezone UTC
for _ in $(seq 1 30); do [ "$(timedatectl show -p NTPSynchronized --value)" = yes ] && break; sleep 2; done

echo "6. sign-in with a key only"
[ -s ~/.ssh/authorized_keys ] || { echo "[FAIL] no SSH key for this user: password sign-in was not switched off"; exit 1; }
# The first file that names a setting wins: 01 comes before the cloud image's own files.
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/01-kodspot.conf >/dev/null
sudo sshd -t; sudo systemctl reload ssh

echo; echo "RESULT"; bad=0
check() { local d="$1"; shift; if "$@" >/dev/null 2>&1; then echo "  ok   - $d"; else echo "  FAIL - $d"; bad=1; fi; }
check "Docker answers" sudo docker info
check "Docker Compose" docker compose version
check "swap is on" bash -c "swapon --show=NAME --noheadings | grep -qx /swapfile"
check "clock is UTC" [ "$(timedatectl show -p Timezone --value)" = UTC ]
check "clock is set from the network" [ "$(timedatectl show -p NTPSynchronized --value)" = yes ]
check "no password sign-in" bash -c "sudo sshd -T | grep -qx 'passwordauthentication no'"
for r in "${OPEN[@]}"; do
  # shellcheck disable=SC2086
  check "firewall lets in: ${r##*--dport } (${r:3:3})" sudo iptables -C INPUT $r -j ACCEPT
done
check "the firewall file holds no Docker rules" bash -c "! sudo grep -q DOCKER $RULES"
if [ -e /var/run/reboot-required ]; then echo "  note - updates need one restart: sudo reboot"; fi
echo "Sign out and in again once, so that docker works without sudo."
exit "$bad"

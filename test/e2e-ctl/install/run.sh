#!/usr/bin/env bash
# Install e2e of `n8c ctl`: a bare Ubuntu server (systemd as PID 1, nothing that n8c ctl
# installs) gets a REAL install from the n8c server binary: Postgres and nginx from apt, Node.js
# from NodeSource, real n8n from npm, qdrant from its GitHub release. Then it checks the result,
# idempotency, convergence, foreign-state refusals and a failure halfway, and discover on the
# installed host (k) and on a stack set up by hand (k2). A second real install (j) has no nginx
# block and n8n on the container's own address, behind an nginx in another container that uses
# the server block of the install guide (docs/ctl/install.md). Slow (about 10-40 minutes; the
# two npm installs of n8n are most of it). Every container and network it starts is removed at
# the end (KEEP=1 keeps them after a failure).
#
#   npm run e2e:ctl:install                 Ubuntu 24.04
#   UBUNTU=22.04 npm run e2e:ctl:install    Ubuntu 22.04
set -euo pipefail
cd "$(dirname "$0")/../../.."

ubuntu="${UBUNTU:-24.04}"
case "$(uname -m)" in
  arm64 | aarch64) arch=aarch64 other=x86_64 ;;
  *) arch=x86_64 other=aarch64 ;;
esac
# sha256 of dist-qdrant.zip of qdrant-web-ui v0.2.12 (the same file for every architecture).
webui_sum=b2a898ce3a4b59e8e074415369e3c37fa8b245d43bb0757154909bdc150bd839
# sha256 digests GitHub reports for the qdrant v1.18.1 release assets.
qdrant_sum() {
  case "$1" in
    aarch64) echo 4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be ;;
    x86_64) echo 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67 ;;
  esac
}

# A dummy SMTP password with characters that need care in YAML and in a systemd
# EnvironmentFile: space, #, $, a double quote and a backslash. Never printed.
SMTP_DUMMY='p w#1$x"y\z'

image="n8c-ctl-e2e-install:$ubuntu"
tag="n8c-ctl-e2e-install-$$"
work="$(mktemp -d)"
containers=""
networks=""
# KEEP=1 keeps the containers of a failed run for a look inside.
cleanup() {
  local code=$?
  if [ "${KEEP:-}" = 1 ] && [ "$code" -ne 0 ]; then
    echo "KEEP=1: containers left running:$containers" >&2
  else
    for c in $containers; do docker rm -f "$c" >/dev/null 2>&1 || true; done
    for n in $networks; do docker network rm "$n" >/dev/null 2>&1 || true; done
  fi
  rm -rf "$work"
}
trap cleanup EXIT

started=$SECONDS
phase() { echo "== [$(((SECONDS - started) / 60))m$(((SECONDS - started) % 60))s] $*"; }
fail() {
  echo "e2e:ctl:install FAILED: $1" >&2
  exit 1
}

# --- build ------------------------------------------------------------------------------------
phase "build the n8c server binary for $arch and the Ubuntu $ubuntu image"
bash test/e2e-ctl/build.sh "$arch" "$work/n8c"
docker build -q --build-arg "UBUNTU=$ubuntu" -t "$image" test/e2e-ctl/install >/dev/null

# Config variants, all from test/e2e-ctl/install/config.yaml.
base=test/e2e-ctl/install/config.yaml
sed "s/QDRANT_SHA256/$(qdrant_sum "$arch")/" "$base" >"$work/config.yaml"
sed "s/QDRANT_SHA256/$(qdrant_sum "$other")/" "$base" >"$work/config-badsum.yaml"
sed 's/clientMaxBodySize: 16m/clientMaxBodySize: 32m/' "$work/config.yaml" >"$work/config-32m.yaml"
sed 's/swapSize: 0/swapSize: 1G/' "$work/config-32m.yaml" >"$work/config-swap.yaml"
sed 's/version: 2.49.9/version: 2.49.8/' "$work/config-32m.yaml" >"$work/config-other.yaml"
# The qdrant.webUi block added to an installed host's config, with the right and a wrong digest.
with_webui() {
  awk -v sum="$1" '{ print } /^  grpcPort: 6334$/ {
    print "  webUi:"; print "    version: 0.2.12"; print "    sha256: \"" sum "\"" }' "$work/config-32m.yaml"
}
with_webui "$webui_sum" >"$work/config-webui.yaml"
with_webui "$(printf '0%.0s' $(seq 1 64))" >"$work/config-webui-badsum.yaml"
grep -q "^    sha256: \"$webui_sum\"\$" "$work/config-webui.yaml" || fail "could not write the web ui config"
printf '%s\n' "smtpPassword: '$SMTP_DUMMY'" >"$work/secrets.yaml"
cp test/e2e-ctl/install/inspect.sh "$work/inspect.sh"
cp test/e2e-ctl/install/proxy-check.sh "$work/proxy-check.sh"
# The external proxy's nginx config, exactly as the install guide gives it (between its markers),
# and the address of n8n that its proxy_pass names (part j puts the n8n container's own there).
guide=docs/ctl/install.md
awk '/<!-- external-proxy-nginx:end -->/ { on = 0 } on && !/^```/ { print }
  /<!-- external-proxy-nginx:begin -->/ { on = 1 }' "$guide" >"$work/guide-nginx.conf"
guide_ip="$(sed -n 's#^ *proxy_pass http://\([0-9.]*\):5678;$#\1#p' "$work/guide-nginx.conf" | head -1)"
[ -n "$guide_ip" ] || fail "no external proxy server block found in $guide"

# --- helpers ----------------------------------------------------------------------------------
x() {
  local c=$1
  shift
  docker exec "$c" "$@"
}

# boot NAME [DOCKER RUN OPTIONS...]: a fresh container with systemd running, the binary as
# /usr/local/bin/n8c, the config and the secrets.
boot() {
  local c="$tag-$1" state=""
  shift
  containers="$containers $c"
  docker run -d --name "$c" "$@" --hostname n8c-ctl-e2e --privileged --cgroupns=host \
    -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$image" >/dev/null
  for _ in $(seq 1 60); do
    state="$(x "$c" systemctl is-system-running 2>/dev/null || true)"
    case "$state" in running | degraded) break ;; esac
    sleep 1
  done
  [ "$state" = "running" ] || {
    x "$c" systemctl --failed --no-pager >&2 || true
    fail "$c: systemd did not reach running (state: '${state:-none}')"
  }
  docker cp -q "$work/n8c" "$c:/usr/local/bin/n8c"
  docker cp -q "$work/inspect.sh" "$c:/usr/local/sbin/e2e-inspect"
  x "$c" mkdir -p /etc/n8nctl /root/captured
  docker cp -q "$work/secrets.yaml" "$c:/etc/n8nctl/secrets.yaml"
  x "$c" sh -c 'chown root:root /etc/n8nctl/secrets.yaml && chmod 600 /etc/n8nctl/secrets.yaml'
  use_config "$c" config.yaml
}

use_config() { docker cp -q "$work/$2" "$1:/etc/n8nctl/config.yaml"; }

# ctl NAME LABEL ARGS...: run `n8c ctl ARGS`, keep its combined output in $out (and a copy in
# the container for the secret search), its exit code in $code.
out=""
code=0
# Working folder for n8c (docker exec -w); empty means the image's default (/).
wd=""
ctl() {
  local c=$1 label=$2
  shift 2
  set +e
  out="$(docker exec ${wd:+-w "$wd"} "$c" n8c ctl "$@" 2>&1 </dev/null)"
  code=$?
  set -e
  printf '%s\n' "$out" >"$work/$label.out"
  docker cp -q "$work/$label.out" "$c:/root/captured/$label.out"
}

expect_code() {
  [ "$code" -eq "$2" ] || {
    echo "$out" >&2
    fail "$1: exit $code, want $2"
  }
}

has() { grep -qF -- "$2" <<<"$out" || {
  echo "$out" >&2
  fail "$1: output lacks '$2'"
}; }

# Command lines of every process, sampled while an install runs (for the secret search).
watch_ps() { x "$1" sh -c 'echo $$ >/run/e2e-ps.pid; exec /usr/local/sbin/e2e-inspect watch-ps' & }
stop_ps() { x "$1" sh -c 'kill "$(cat /run/e2e-ps.pid)"' || true; wait || true; }

# Everything install could have changed, as one text to compare before and after.
snapshot() { x "$1" /usr/local/sbin/e2e-inspect snapshot; }

# The container's disk is the Docker VM's disk. When that is 90% full or more, status rightly
# fails "disk /"; that says something about this machine, not about n8c. Such a failure is
# accepted (and reported) only when df in the container agrees.
disk_full() {
  local use
  use="$(x "$main" df -Pk / | awk 'NR == 2 { print $5 }' | tr -dc 0-9)"
  [ "$use" -ge 89 ]
}

# The FAIL lines of $out other than the ones allowed ("disk /" on a full Docker disk).
unexpected_fails() {
  local allowed="$1"
  grep '^FAIL' <<<"$out" | grep -vE "^FAIL ($allowed) " |
    { if disk_full; then grep -vE '^FAIL disk / '; else cat; fi; } || true
}

# install_ok LABEL: install ended with a passing status, apart from a full Docker disk.
install_ok() {
  local fails
  fails="$(unexpected_fails "newest backup")"
  if [ "$code" -eq 0 ]; then
    has "$1" "all checks passed, 1 warning"
  elif [ "$code" -eq 1 ] && [ -z "$fails" ] && grep -q '^FAIL disk / ' <<<"$out" &&
    has "$1" "install finished, but the status report has failures"; then
    echo "NOTE $1: only 'disk /' failed: the Docker VM disk is $(x "$main" df -h / | awk 'NR == 2 { print $5 }') full"
  else
    echo "$out" >&2
    fail "$1: install exit $code"
  fi
  has "$1" "WARN newest backup              no backups yet; the backup timer has not run"
}

# Names of the steps a run applied ("postgres: ..." step names contain a colon themselves).
applied() { grep -E '^apply ' <<<"$out" | sed -E 's/^apply (postgres: [^:]+|[^:]+): .*/\1/' | sort; }

# --- a. dry run ------------------------------------------------------------------------------
main="$tag-main"
boot main
phase "a. install --dry-run changes nothing"
before="$(snapshot "$main")"
ctl "$main" dry-run install --dry-run
expect_code "dry run" 0
echo "$out" | tail -3
has "dry run" "would postgres: packages: not installed: postgresql, postgresql-contrib"
has "dry run" "would n8n package: npm install -g n8n@2.49.9"
has "dry run" "would qdrant binary 1.18.1"
has "dry run" "would backup timer enabled"
has "dry run" "dry run: 31 steps would run, 1 already done"
[ "$(snapshot "$main")" = "$before" ] || {
  diff <(echo "$before") <(snapshot "$main") >&2 || true
  fail "dry run changed the host"
}
for p in /var/log/n8nctl /run/n8nctl.lock /var/lib/n8nctl; do
  x "$main" test ! -e "$p" || fail "the dry run left $p"
done

# --- b. no --yes without a terminal -----------------------------------------------------------
phase "b. install without --yes and without a terminal"
ctl "$main" no-yes install
expect_code "install without --yes" 2
has "install without --yes" "pass --yes"
[ "$(snapshot "$main")" = "$before" ] || fail "install without --yes changed the host"

# --- i. a failure halfway, then c. the real install ------------------------------------------
# Both run from an operator's home folder, as `sudo n8c ctl install` typed there would: n8c ctl
# runs every command from /, so an .npmrc in that folder (here one that points npm to a
# registry that does not answer) and its owner do not matter.
x "$main" sh -c 'useradd -m -s /bin/sh opsuser && chmod 700 /home/opsuser &&
  printf "registry=http://127.0.0.1:9/\nprefix=/home/opsuser/npm-prefix\n" >/home/opsuser/.npmrc &&
  echo "{}" >/home/opsuser/package.json && chown -R opsuser:opsuser /home/opsuser'
wd=/home/opsuser
phase "i. install --yes with the wrong qdrant checksum fails at the qdrant binary step"
use_config "$main" config-badsum.yaml
watch_ps "$main"
ctl "$main" install-badsum install --yes
stop_ps "$main"
expect_code "install with a wrong checksum" 1
has "wrong checksum" 'ERROR install failed at step "qdrant binary 1.18.1": sha256 of '
has "wrong checksum" "the release tarball for this host's architecture ($arch)"
grep -E '^(apply|ERROR)' <<<"$out" | cut -c1-110
x "$main" pg_isready -q || fail "postgres should stay after the failure"
x "$main" systemctl is-active --quiet n8n || fail "n8n should stay running after the failure"
x "$main" test ! -e /usr/local/bin/qdrant || fail "no qdrant binary after a checksum mismatch"
recorded="$(x "$main" /usr/local/sbin/e2e-inspect recorded)"
[ "$recorded" = "n8n node postgres" ] || fail "state after the failure: '$recorded'"

phase "c. fixed config: install --yes completes and is not refused as foreign"
use_config "$main" config.yaml
watch_ps "$main"
ctl "$main" install install --yes
stop_ps "$main"
grep -E '^(apply|skip|ERROR|WARN|FAIL|install:|all checks)' <<<"$out" | cut -c1-110
install_ok "install"
has "install" "preflight passed"
recorded="$(x "$main" /usr/local/sbin/e2e-inspect recorded)"
[ "$recorded" = "backupTimer n8n nginx node postgres qdrant" ] || fail "state: '$recorded'"
wd=""
# The backup timer's service keeps n8nctl's unit name and runs the n8c server binary.
x "$main" grep -qxF 'ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8nctl/config.yaml' \
  /etc/systemd/system/n8nctl-backup.service || fail "n8nctl-backup.service does not run n8c ctl backup"

phase "c. status on the freshly installed host"
ctl "$main" status status
echo "$out" | grep -v '^OK' || true
expect_code "status" 1
has "status" "FAIL newest backup              no backups"
[ -z "$(unexpected_fails "newest backup")" ] || fail "status: only the backup check may fail"

# --- d. real behaviour ------------------------------------------------------------------------
phase "d. n8n through nginx, loopback listeners, qdrant key, migrations, n8n's view of its env"
x "$main" /usr/local/sbin/e2e-inspect behaviour "$(printf '%s' "$SMTP_DUMMY" | shasum -a 256 | cut -d' ' -f1)" ||
  fail "real behaviour checks failed (see above)"

# --- e. secrets -------------------------------------------------------------------------------
phase "e. secret files and modes; no secret in logs, journal, output or ps"
x "$main" /usr/local/sbin/e2e-inspect secrets || fail "secret checks failed (see above)"

# --- f. idempotency ---------------------------------------------------------------------------
phase "f. a second install --yes applies nothing and restarts nothing"
stamps="$(x "$main" /usr/local/sbin/e2e-inspect stamps)"
ctl "$main" install-again install --yes
install_ok "second install"
has "second install" "install: 0 steps applied, 32 already done"
[ -z "$(applied)" ] || fail "second install applied: $(applied)"
[ "$(x "$main" /usr/local/sbin/e2e-inspect stamps)" = "$stamps" ] ||
  fail "second install restarted a service: $stamps"
x "$main" sh -c '! grep -hE "systemctl (restart|reload|enable)" "$(ls -t /var/log/n8nctl/*-install.log | head -1)"' ||
  fail "second install ran a restart, reload or enable"

# --- k. discover on the installed host ----------------------------------------------------------
# The template discover writes from what runs here is this host's config, but for the schedule and
# keep, which it has commented out: with them uncommented install has nothing to do. Docker
# Desktop's VM has swap, which a container sees in /proc/swaps but cannot use (see swap below):
# then swapSize is set back to 0 for the dry run.
phase "k. discover on the installed host: its own config, nothing open, nothing changed"
before="$(snapshot "$main")"
ctl "$main" k-print discover
expect_code "discover" 0
printed="$out"
ctl "$main" k-discover discover --output /root/discovered.yaml
expect_code "discover --output" 0
echo "$out"
has "discover --output" "wrote /root/discovered.yaml: every value was found or has a default to check"
[ "$(x "$main" cat /root/discovered.yaml)" = "$printed" ] ||
  fail "discover printed another template than the one it wrote"
x "$main" cp /root/discovered.yaml /root/captured/discovered.yaml
x "$main" sed -n '/^# What discover found here:/,/^$/p' /root/discovered.yaml
x "$main" grep -qE ': "FILL IN"$' /root/discovered.yaml && fail "the template has a FILL IN value"
x "$main" grep -qE '^# - n8n 2\.49\.9 runs as the systemd unit n8n\.service \(pid [0-9]+\)\.$' \
  /root/discovered.yaml || fail "the template does not name n8n's unit"
ctl "$main" k-again discover --output /root/discovered.yaml
expect_code "discover onto an existing file" 1
has "discover onto an existing file" "discover never overwrites a file"
set +e
out="$(docker exec -u opsuser "$main" n8c ctl discover 2>&1 </dev/null)"
code=$?
set -e
expect_code "discover as a user" 1
has "discover as a user" "discover must run as root (use sudo)"
[ "$(snapshot "$main")" = "$before" ] || fail "discover changed the host"
x "$main" /usr/local/sbin/e2e-inspect secrets || fail "a secret is in discover's output"

phase "k. install --dry-run with the discovered config: only the timer goes; uncommented, nothing"
x "$main" cp /root/discovered.yaml /etc/n8nctl/config.yaml
if [ -n "$(x "$main" awk 'NR > 1' /proc/swaps)" ]; then
  echo "NOTE the Docker VM has swap; swapSize set back to 0 for the dry run"
  x "$main" sed -i 's/^  swapSize: .*/  swapSize: 0/' /etc/n8nctl/config.yaml
fi
ctl "$main" k-dry-off install --dry-run
expect_code "dry run without a schedule" 0
has "dry run without a schedule" "would backup timer off: "
has "dry run without a schedule" "dry run: 1 steps would run, 30 already done"
x "$main" sed -i 's/^  # \(schedule\|keep\): /  \1: /' /etc/n8nctl/config.yaml
ctl "$main" k-dry install --dry-run
expect_code "dry run with the discovered config" 0
has "dry run with the discovered config" "dry run: 0 steps would run, 32 already done"
use_config "$main" config.yaml
# The release binary, for the qdrant of the stack set up by hand (k2).
docker cp -q "$main:/usr/local/bin/qdrant" "$work/qdrant"

# --- g. convergence ---------------------------------------------------------------------------
phase "g. stopped n8n, missing vhost link, new clientMaxBodySize: install repairs exactly those"
x "$main" systemctl stop n8n
x "$main" rm /etc/nginx/sites-enabled/n8n
use_config "$main" config-32m.yaml
ctl "$main" converge install --yes
install_ok "converge"
want="$(printf '%s\n' "n8n readiness" "n8n service" "nginx running" "nginx vhost n8n")"
[ "$(applied)" = "$want" ] || fail "converge applied: $(applied | paste -sd, -)"
x "$main" grep -q "client_max_body_size 32m;" /etc/nginx/sites-available/n8n
[ "$(x "$main" readlink /etc/nginx/sites-enabled/n8n)" = /etc/nginx/sites-available/n8n ]
x "$main" systemctl is-active --quiet n8n
x "$main" sh -c 'grep -hE "[$] systemctl (reload|restart) " "$(ls -t /var/log/n8nctl/*-install.log | head -1)"'

# --- swap: a non-zero size fails cleanly in a container and records nothing --------------------
phase "swap: system.swapSize 1G on a host that refuses swap"
use_config "$main" config-swap.yaml
fstab="$(x "$main" cat /etc/fstab)"
ctl "$main" swap install --yes
expect_code "swap" 1
# swapon refuses a file on the container's overlay file system (fallocate may refuse first).
has "swap" 'ERROR install failed at step "swap file /swapfile (1G)": '
grep '^ERROR install failed' <<<"$out" | cut -c1-160
x "$main" test ! -e /swapfile || fail "the swap file should be removed"
[ "$(x "$main" cat /etc/fstab)" = "$fstab" ] || fail "fstab changed"
x "$main" /usr/local/sbin/e2e-inspect recorded | grep -qw swap && fail "swap was recorded"

# --- w. the qdrant Web UI added to an installed host -------------------------------------------
# The upgrade path of an installed 0.2.1 server: the same config plus the qdrant.webUi block.
phase "w. the qdrant.webUi block on the installed host: dry run"
use_config "$main" config-webui.yaml
ctl "$main" webui-dry install --dry-run
expect_code "web ui dry run" 0
grep -E '^(would|dry run)' <<<"$out"
has "web ui dry run" "would qdrant web ui 0.2.12: /usr/local/share/qdrant-web-ui/0.2.12 is missing"
has "web ui dry run" "would qdrant config: /etc/qdrant/config.yaml differs from the template"
has "web ui dry run" "would qdrant web ui served: http://127.0.0.1:6333/dashboard/ answers HTTP 401"
has "web ui dry run" "dry run: 3 steps would run, 31 already done"

phase "w. a wrong qdrant.webUi.sha256 fails before unpacking; nothing is left, nothing restarts"
stamps="$(x "$main" /usr/local/sbin/e2e-inspect stamps)"
qconfig="$(x "$main" sha256sum /etc/qdrant/config.yaml)"
use_config "$main" config-webui-badsum.yaml
ctl "$main" webui-badsum install --yes
expect_code "web ui wrong checksum" 1
has "web ui wrong checksum" 'ERROR install failed at step "qdrant web ui 0.2.12": sha256 of dist-qdrant.zip is '
x "$main" test ! -e /usr/local/share/qdrant-web-ui || fail "web ui files after a checksum mismatch"
x "$main" sh -c '! ls -d /tmp/n8nctl-qdrant-web-ui.* 2>/dev/null' || fail "the download was left"
[ "$(x "$main" sha256sum /etc/qdrant/config.yaml)" = "$qconfig" ] || fail "the qdrant config changed"
[ "$(x "$main" /usr/local/sbin/e2e-inspect stamps)" = "$stamps" ] ||
  fail "a service restarted after the checksum mismatch"

phase "w. install --yes with the block: only the web ui and qdrant config and restart apply"
use_config "$main" config-webui.yaml
watch_ps "$main"
ctl "$main" webui install --yes
stop_ps "$main"
grep -E '^(apply|ERROR|FAIL|install:|all checks)' <<<"$out" | cut -c1-110
install_ok "web ui install"
has "web ui install" "OK   qdrant web ui              qdrant-web-ui 0.2.12 served at /dashboard/"
for s in "qdrant web ui 0.2.12" "qdrant config" "qdrant service"; do
  applied | grep -qxF "$s" || fail "web ui install did not apply '$s': $(applied | paste -sd, -)"
done
extra="$(applied | grep -vxE 'qdrant web ui 0\.2\.12|qdrant config|qdrant service|qdrant readiness|qdrant web ui served' || true)"
[ -z "$extra" ] || fail "web ui install applied more: $extra"
after="$(x "$main" /usr/local/sbin/e2e-inspect stamps)"
for u in '^n8n ' '^nginx [^w]' '^postgresql@' '^nginx workers '; do
  [ "$(grep -E "$u" <<<"$after")" = "$(grep -E "$u" <<<"$stamps")" ] || fail "'$u' was restarted"
done
[ "$(grep '^qdrant ' <<<"$after")" != "$(grep '^qdrant ' <<<"$stamps")" ] || fail "qdrant did not restart"
[ "$(x "$main" sh -c 'grep -c "[$] systemctl restart qdrant" "$(ls -t /var/log/n8nctl/*-install.log | head -1)"')" = 1 ] ||
  fail "qdrant was not restarted exactly once"
echo "  ok   n8n, Postgres and nginx kept running; qdrant restarted once"
x "$main" /usr/local/sbin/e2e-inspect webui 0.2.12 || fail "web ui checks failed (see above)"
x "$main" /usr/local/sbin/e2e-inspect secrets || fail "secret checks failed after the web ui install"

phase "w. a second install --yes applies nothing; status shows the web ui"
stamps="$(x "$main" /usr/local/sbin/e2e-inspect stamps)"
ctl "$main" webui-again install --yes
install_ok "web ui second install"
has "web ui second install" "install: 0 steps applied, 34 already done"
[ "$(x "$main" /usr/local/sbin/e2e-inspect stamps)" = "$stamps" ] ||
  fail "the second web ui install restarted a service"
ctl "$main" webui-status status
expect_code "web ui status" 1
has "web ui status" "OK   qdrant web ui              qdrant-web-ui 0.2.12 served at /dashboard/"
has "web ui status" " of 25 checks failed"
[ -z "$(unexpected_fails "newest backup")" ] || fail "web ui status: only the backup check may fail"

# --- h3 (own n8n). Another n8n version in the config is refused, pointing to upgrade ----------
phase "h. own n8n, config at another version: refused, pointing to upgrade"
use_config "$main" config-other.yaml
before="$(snapshot "$main")"
ctl "$main" other-version install --yes
expect_code "other version" 1
has "other version" "ERROR preflight: n8n 2.49.9 is installed but the config says 2.49.8; install never changes the n8n version: use \`n8c ctl upgrade\`"
[ "$(snapshot "$main")" = "$before" ] || fail "a refused install changed the host"
docker rm -f "$main" >/dev/null

# --- h. foreign state in fresh containers -----------------------------------------------------
refused() {
  local c=$1 label=$2 want=$3
  before="$(snapshot "$c")"
  ctl "$c" "$label" install --yes
  expect_code "$label" 1
  has "$label" "$want"
  has "$label" "ERROR install stopped before changing anything"
  [ "$(snapshot "$c")" = "$before" ] || fail "$label: the refused install changed the host"
  docker rm -f "$c" >/dev/null
}

phase "h1. nginx installed by hand: refused"
boot nginx
# On a kernel without IPv6 the package's start fails on the default site's [::]:80; the hand
# install is then finished as an operator would: without the default site, apt once more.
x "$tag-nginx" sh -c 'export DEBIAN_FRONTEND=noninteractive; apt-get -qq update &&
  { apt-get -qq install -y nginx >/dev/null 2>&1 || { [ ! -e /proc/net/if_inet6 ] &&
    rm -f /etc/nginx/sites-enabled/default && apt-get -qq install -y nginx >/dev/null; }; }'
refused "$tag-nginx" foreign-nginx \
  "ERROR preflight: nginx is already on this host (nginx.service), but n8c did not install it"

phase "h2. something else listening on 5678: refused"
boot port
x "$tag-port" systemd-run --unit e2e-listener systemd-socket-activate -l 5678 /bin/cat >/dev/null
for _ in $(seq 1 20); do x "$tag-port" ss -Htln | grep -q ':5678 ' && break || sleep 0.5; done
refused "$tag-port" foreign-port \
  "ERROR preflight: port 5678 (n8n) is in use, but n8c did not install n8n"

phase "h3. n8n at another version installed by hand: refused, pointing to upgrade"
boot n8n
x "$tag-n8n" sh -c 'mkdir -p /usr/lib/node_modules/n8n && echo "{\"name\":\"n8n\",\"version\":\"1.123.4\"}" >/usr/lib/node_modules/n8n/package.json'
refused "$tag-n8n" foreign-n8n \
  "n8n 1.123.4 is already on this host (/usr/lib/node_modules/n8n/package.json), but n8c did not install it; install never replaces or changes the version of an existing n8n (that is \`n8c ctl upgrade\`"

# --- k2. discover on a stack set up by hand --------------------------------------------------
# n8n is a stand-in: its ps line is "n8n start", its package.json is where npm -g puts it, its
# settings are in the .env of its folder and in its environment, as a hand install has them.
# qdrant is the real release binary on other ports, its storage outside what snapshot reads.
# nginx is from apt, with a server block of its own. Secrets have markers that must show up
# nowhere.
phase "k2. discover on a stack set up by hand: only postgres.user is left to fill in"
boot hand
hand="$tag-hand"
x "$hand" sh -c 'export DEBIAN_FRONTEND=noninteractive; apt-get -qq update &&
  { apt-get -qq install -y nginx >/dev/null 2>&1 || { [ ! -e /proc/net/if_inet6 ] &&
    rm -f /etc/nginx/sites-enabled/default && apt-get -qq install -y nginx >/dev/null; }; }'
x "$hand" mkdir -p /srv/vectors /opt/n8n-app /usr/lib/node_modules/n8n
docker cp -q "$work/qdrant" "$hand:/srv/vectors/qdrant"
x "$hand" systemd-run --unit vectors -p WorkingDirectory=/srv/vectors \
  -E QDRANT__SERVICE__HTTP_PORT=6433 -E QDRANT__SERVICE__GRPC_PORT=6434 \
  -E QDRANT__TELEMETRY_DISABLED=true /srv/vectors/qdrant >/dev/null
x "$hand" sh -c 'echo "{\"name\":\"n8n\",\"version\":\"1.123.4\"}" >/usr/lib/node_modules/n8n/package.json'
hand_secrets="hand-db-SECRET-41d7 hand-smtp-SECRET-9b02 hand-key-SECRET-c5e8"
cat >"$work/hand.env" <<'EOF'
# n8n settings, as a hand install keeps them
N8N_HOST=n8n.hand.example.test
N8N_PROTOCOL=https
DB_TYPE=postgresdb
DB_POSTGRESDB_HOST=127.0.0.1
DB_POSTGRESDB_DATABASE=n8n_prod
DB_POSTGRESDB_PASSWORD="hand-db-SECRET-41d7"
N8N_EMAIL_MODE=smtp
export N8N_SMTP_HOST=smtp.hand.example.test
N8N_SMTP_PORT=587
N8N_SMTP_USER=mailer
N8N_SMTP_SENDER=n8n@hand.example.test # the From address
N8N_SMTP_SSL=false
N8N_SMTP_PASS='hand-smtp-SECRET-9b02'
EOF
docker cp -q "$work/hand.env" "$hand:/opt/n8n-app/.env"
x "$hand" systemd-run --unit foreign-n8n -p WorkingDirectory=/opt/n8n-app -p MemoryHigh=1G \
  -p MemoryMax=1536M -E N8N_ENCRYPTION_KEY=hand-key-SECRET-c5e8 \
  /bin/bash -c 'exec -a "n8n start" systemd-socket-activate -l 127.0.0.1:5678 /bin/cat' >/dev/null
cat >"$work/hand-nginx.conf" <<'EOF'
upstream n8n_app {
    server 127.0.0.1:5678;
}

server {
    listen 80;
    server_name n8n.hand.example.test;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name n8n.hand.example.test;
    ssl_certificate /etc/ssl/certs/n8n-e2e.crt;
    ssl_certificate_key /etc/ssl/private/n8n-e2e.key;
    client_max_body_size 64m;

    location / {
        proxy_pass http://n8n_app;
        proxy_http_version 1.1;
    }
}
EOF
docker cp -q "$work/hand-nginx.conf" "$hand:/etc/nginx/conf.d/n8n.conf"
x "$hand" sh -c 'nginx -t 2>/dev/null && systemctl reload-or-restart nginx' || fail "the hand nginx config"
for _ in $(seq 1 40); do
  listening="$(x "$hand" ss -Htln | awk '{ print $4 }')"
  grep -q ':5678$' <<<"$listening" && grep -q ':6433$' <<<"$listening" &&
    grep -q ':443$' <<<"$listening" && break
  sleep 0.5
done
grep -q ':6433$' <<<"$listening" || fail "qdrant did not start: $(x "$hand" journalctl -u vectors -o cat | tail -5)"

before="$(snapshot "$hand")"
ctl "$hand" k2-discover discover --output /root/discovered.yaml
expect_code "discover on the hand stack" 0
echo "$out"
has "discover on the hand stack" "wrote /root/discovered.yaml: 1 value to fill in: postgres.user"
[ "$(snapshot "$hand")" = "$before" ] || fail "discover changed the hand stack's host"
template="$(x "$hand" cat /root/discovered.yaml)"
for secret in $hand_secrets; do
  grep -qF "$secret" <<<"$template$out" && fail "a secret of the hand stack is in the template"
done
echo "  ok   no secret of the hand stack in the template or the output"
x "$hand" sed -n '/^# What discover found here:/,/^$/p' /root/discovered.yaml
# Nothing names the script that this n8n runs, so its version is a guess to check, not in the header.
for note in "n8n runs as the systemd unit foreign-n8n.service" "check: a guess:" \
  "nginx proxies to n8n for n8n.hand.example.test" "N8N_ENCRYPTION_KEY" \
  "smtpPassword" "qdrant 1.18.1 answers on port 6433"; do
  grep -qF "$note" <<<"$template" || fail "the template does not say '$note'"
done
# The values, without the comments, after the one FILL IN is filled in.
swap=0
[ -z "$(x "$hand" awk 'NR > 1' /proc/swaps)" ] || swap=VM
values="$(sed -e '/^ *#/d' -e '/^$/d' -e 's/ *#.*$//' -e "s/^  swapSize: .*/  swapSize: $swap/" <<<"$template")"
# This qdrant is not n8c's, so its values are in backup.qdrant and the qdrant block is a comment. The
# folders are qdrant's defaults in the unit's WorkingDirectory=.
want="$(
  cat <<EOF
n8n:
  version: 1.123.4
  domain: n8n.hand.example.test
  port: 5678
  listenAddress: 127.0.0.1
  memoryHigh: 1G
  memoryMax: 1536M
  smtp:
    host: smtp.hand.example.test
    port: 587
    user: mailer
    sender: n8n@hand.example.test
    ssl: false
postgres:
  database: n8n_prod
  user: "FILL IN"
nginx:
  certificate: /etc/ssl/certs/n8n-e2e.crt
  certificateKey: /etc/ssl/private/n8n-e2e.key
  clientMaxBodySize: 64m
system:
  swapSize: $swap
backup:
  directory: /var/backups/n8n
  qdrant:
    unit: vectors.service
    httpPort: 6433
    storagePath: /srv/vectors/storage
    snapshotsPath: /srv/vectors/snapshots
EOF
)"
[ "$values" = "$want" ] || {
  diff <(echo "$want") <(echo "$values") >&2 || true
  fail "the hand stack's template has other values"
}
echo "  ok   every value as the hand stack has it"
prose="$(sed 's/^[ #]*#//' <<<"$template" | tr -s ' \n' ' ')"
grep -qF "would refuse this qdrant as it is now: vectors.service cannot be restored: it sets Environment=" \
  <<<"$prose" || fail "the template does not say that a restore refuses vectors.service"
# The two edits that the comment names for a clean host give the qdrant block, with this qdrant's values.
swapped="$(sed -e '/^# qdrant:$/,/^$/s/^# //' -e '/^  qdrant:$/,$d' <<<"$template" |
  sed -n '/^qdrant:$/,/^$/p' | sed -e '/^ *#/d' -e '/^$/d')"
[ "$swapped" = "qdrant:
  version: 1.18.1
  sha256: $(qdrant_sum "$arch")
  httpPort: 6433
  grpcPort: 6434" ] || fail "the commented qdrant block has other values: $swapped"
echo "  ok   a unit that a restore refuses is named, and the qdrant block is there for a clean host"

phase "k2. n8c ctl refuses the template until the FILL IN is filled in"
ctl "$hand" k2-status status --config /root/discovered.yaml
expect_code "status with a FILL IN" 2
has "status with a FILL IN" "config: postgres.user: still FILL IN; put the value in (the comment above it says what)"
x "$hand" sh -c 'sed "s/^  user: \"FILL IN\"\$/  user: n8n_user/" /root/discovered.yaml >/root/filled.yaml'
ctl "$hand" k2-filled status --config /root/filled.yaml
expect_code "status with the filled template" 1
grep -q '^config:' <<<"$out" && fail "the filled template is refused: $out"
ctl "$hand" k2-install install --dry-run --config /root/filled.yaml
expect_code "install with the filled template on the hand stack" 1
has "install with the filled template on the hand stack" "but n8c did not install it"
grep '^ERROR' <<<"$out" | cut -c1-140
docker rm -f "$hand" >/dev/null

# --- j. no nginx block: n8n on the host's private address, nginx on another host --------------
phase "j. no nginx block, n8n.listenAddress = the container's own address"
net="$tag-net"
docker network create "$net" >/dev/null
networks="$networks $net"
boot j --network "$net"
main="$tag-j"
ip="$(docker inspect -f "{{ (index .NetworkSettings.Networks \"$net\").IPAddress }}" "$main")"
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "no IPv4 address for $main: '$ip'"
# The base config without its nginx block, plus n8n.listenAddress.
awk -v ip="$ip" '/^nginx:/ { skip = 1; next } skip && /^$/ { skip = 0 } skip { next }
  { print } /^  port: 5678$/ { print "  listenAddress: " ip }' "$work/config.yaml" \
  >"$work/config-nonginx.yaml"
grep -q "^  listenAddress: $ip\$" "$work/config-nonginx.yaml" &&
  ! grep -q '^nginx:' "$work/config-nonginx.yaml" || fail "could not write the no-nginx config"
use_config "$main" config-nonginx.yaml

ctl "$main" j-install install --yes
grep -E '^(apply|skip|ERROR|WARN|FAIL|install:|all checks)' <<<"$out" | cut -c1-110
install_ok "j install"
# Already done: "postgres: running" (apt starts the cluster it creates, as on a real server),
# "postgres: schema public" and "postgres: login test as n8n_user".
has "j install" "install: 25 steps applied, 3 already done"
grep -qi nginx <<<"$out" && fail "j install: the output mentions nginx"
recorded="$(x "$main" /usr/local/sbin/e2e-inspect recorded)"
[ "$recorded" = "backupTimer n8n node postgres qdrant" ] || fail "j state: '$recorded'"

phase "j. nginx is not installed; n8n listens on exactly $ip:5678"
x "$main" sh -c '! dpkg-query -W -f "\${Status}" nginx 2>/dev/null | grep -q "ok installed"' ||
  fail "the nginx package is installed"
[ "$(x "$main" systemctl show -P LoadState nginx)" = not-found ] || fail "an nginx unit exists"
x "$main" test ! -e /usr/sbin/nginx || fail "/usr/sbin/nginx exists"
x "$main" test ! -e /etc/nginx || fail "/etc/nginx exists"
listeners="$(x "$main" ss -Htln | awk '{ print $4 }')"
grep -E ':(80|443)$' <<<"$listeners" && fail "something listens on port 80 or 443"
n8n_at="$(grep -E ':5678$' <<<"$listeners" | sort | paste -sd' ' -)"
[ "$n8n_at" = "$ip:5678" ] || fail "n8n listens on '$n8n_at', want exactly $ip:5678"
echo "  ok   n8n listens on $n8n_at only; nothing on 80 or 443; no nginx package, unit or files"
code="$(x "$main" curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:5678/healthz || true)"
[ "$code" = 000 ] || fail "n8n answers on 127.0.0.1:5678 ($code)"
[ "$(x "$main" sed -n 's/^N8N_LISTEN_ADDRESS=//p' /etc/n8n/n8n.env)" = "$ip" ] ||
  fail "N8N_LISTEN_ADDRESS is not $ip"
echo "  ok   nothing answers on 127.0.0.1:5678; N8N_LISTEN_ADDRESS=$ip"

ctl "$main" j-status status
echo "$out" | grep -v '^OK' || true
expect_code "j status" 1
grep -qiE 'nginx|port (80|443) ' <<<"$out" && fail "j status has nginx or port 80/443 lines"
has "j status" "OK   port 5678 (n8n)            listening on $ip"
has "j status" " of 20 checks failed"
[ -z "$(unexpected_fails "newest backup")" ] || fail "j status: only the backup check may fail"

phase "j. an nginx on another host, with the guide's server block, proxies https to n8n"
proxy="$tag-proxy"
containers="$containers $proxy"
docker run -d --name "$proxy" --network "$net" --entrypoint sleep "$image" infinity >/dev/null
# The stand-in runs without systemd, so apt must not start nginx (policy-rc.d, as in Ubuntu's
# image); nginx is started by hand below. Without IPv6 the distro default site cannot listen.
x "$proxy" sh -c 'printf "#!/bin/sh\nexit 101\n" >/usr/sbin/policy-rc.d && chmod 755 /usr/sbin/policy-rc.d'
x "$proxy" sh -c 'apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y nginx >/dev/null'
x "$proxy" sh -c '[ -e /proc/net/if_inet6 ] || rm -f /etc/nginx/sites-enabled/default'
sed -e "s/${guide_ip//./\\.}/$ip/g" -e 's/n8n\.example\.com/n8n.example.test/g' \
  -e 's#/etc/ssl/certs/n8n.example.test.crt#/etc/ssl/certs/n8n-e2e.crt#' \
  -e 's#/etc/ssl/private/n8n.example.test.key#/etc/ssl/private/n8n-e2e.key#' \
  "$work/guide-nginx.conf" >"$work/proxy-n8n.conf"
# Without IPv6 nginx cannot open the guide's [::] sockets; the guide says to drop those lines then.
x "$proxy" test -e /proc/net/if_inet6 || sed -i '/^ *listen \[::\]/d' "$work/proxy-n8n.conf"
docker cp -q "$work/proxy-n8n.conf" "$proxy:/etc/nginx/conf.d/n8n.conf"
docker cp -q "$work/proxy-check.sh" "$proxy:/usr/local/sbin/e2e-proxy-check"
x "$proxy" nginx -t 2>&1 | sed 's/^/  /'
x "$proxy" nginx
x "$proxy" /usr/local/sbin/e2e-proxy-check "$ip" || fail "the proxied checks failed (see above)"

phase "e2e:ctl:install passed on Ubuntu $ubuntu ($arch)"

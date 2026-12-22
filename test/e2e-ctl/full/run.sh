#!/usr/bin/env bash
# Full e2e of `n8c ctl`: boot systemd in an Ubuntu 24.04 container with real postgresql, nginx,
# node and qdrant plus a STAND-IN n8n (a tiny node server, not real n8n), then check that
# `n8c ctl status` reads the real output of systemctl, ss, pg_isready, df and friends.
# Also runs the ctl unit tests on Linux, on Deno: the runtime the server binary carries.
# The container is always removed.
#
#   npm run e2e:ctl:full
set -euo pipefail
cd "$(dirname "$0")/../../.."

case "$(uname -m)" in
  arm64 | aarch64) arch=aarch64 ;;
  *) arch=x86_64 ;;
esac

image=n8c-ctl-e2e-full
name="n8c-ctl-e2e-full-$$"
ctx="$(mktemp -d)"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$ctx"
}
trap cleanup EXIT

fail() {
  echo "e2e:ctl:full FAILED: $1" >&2
  exit 1
}

# --- unit tests on Linux, on Deno ------------------------------------------------------------
# The same Deno as the server binary. Type checking is tsc's job: Deno's own check is stricter
# than n8c's settings. cli-ctl.test.ts starts the npm entry with Node.js and skips itself on
# Deno, so it is left out here. A few tests hook node:fs or flock in ways only Node.js follows and
# skip themselves on Deno (DENO_ONLY_SKIPS below); no other test may be skipped. The container may
# make a mount namespace (SYS_ADMIN, no seccomp or AppArmor filter), as root on a Linux host can:
# a real-runner test hides /etc with one.
DENO_ONLY_SKIPS="a flock that cannot be run is the runtime's own error
a lock file removed while it is held reports pid 0
mkdir refuses a path that something else turned into a file in the meantime
readRegularFile neither follows nor waits on what replaced the file after its lstat
readRegularFile gives up on a read that takes longer than its time limit
writeFile sets the mode of its own file, not of a link put in its place
stat gives numbers where /etc/passwd and /etc/group cannot be read"
echo "== ctl unit tests in denoland/deno:2.9.9"
set +e
unit="$(docker run --rm -e NO_COLOR=1 -v "$PWD":/app:ro -w /app \
  --cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -v n8c-ctl-e2e-deno-cache:/deno-dir denoland/deno:2.9.9 \
  deno test -A --no-check --ignore=test/ctl/cli-ctl.test.ts test/ctl 2>&1)"
code=$?
set -e
summary="$(grep -E '^(ok|FAILED) \|' <<<"$unit" || true)"
echo "$summary"
[ "$code" -eq 0 ] || {
  echo "$unit" >&2
  fail "unit tests failed in the Linux container"
}
grep -qE '^ok \| [0-9]+ passed \| 0 failed' <<<"$summary" || fail "unexpected unit summary"
! grep -q 'filtered out' <<<"$summary" || fail "unit tests were filtered out: $summary"
skipped="$(sed -n 's/ \.\.\. ignored ([0-9a-zµ]*)$//p' <<<"$unit" | sort)"
unexpected="$(comm -23 <(echo "$skipped") <(echo "$DENO_ONLY_SKIPS" | sort) | grep . || true)"
[ -z "$unexpected" ] || fail "unit tests were skipped on Deno: $unexpected"

# --- build and boot -------------------------------------------------------------------------
cp -R test/e2e-ctl/full/. "$ctx/"
bash test/e2e-ctl/build.sh "$arch" "$ctx/n8c"
docker build -q -t "$image" "$ctx" >/dev/null

# systemd as PID 1. These flags work on Rancher Desktop (cgroup v2, cgroupfs driver).
docker run -d --name "$name" --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$image" >/dev/null

x() { docker exec "$name" "$@"; }

state=""
for _ in $(seq 1 60); do
  state="$(x systemctl is-system-running 2>/dev/null || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
if [ "$state" != "running" ]; then
  x systemctl --failed --no-pager >&2 || true
  fail "systemd did not reach running (state: '${state:-none}')"
fi

out=""
code=0
run_status() {
  set +e
  out="$(x "$@" n8c ctl status)"
  code=$?
  set -e
}

# Poll until every check passes; services and the backup seed come up after boot.
wait_healthy() {
  for _ in $(seq 1 60); do
    run_status
    [ "$code" -eq 0 ] && return 0
    sleep 1
  done
  echo "$out" >&2
  fail "$1: host did not become healthy"
}

# --- a. healthy host ------------------------------------------------------------------------
wait_healthy "boot"
echo "== healthy host"
echo "$out"
! grep -q '^FAIL' <<<"$out" || fail "healthy host has a FAIL line"
grep -q '^all checks passed$' <<<"$out" || fail "healthy report should end with all checks passed"

json="$(x n8c ctl status --json)"
counts="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  console.log(d.ok, d.checks.length, d.checks.filter((c) => c.ok).length);' <<<"$json")"
[ "$counts" = "true 24 24" ] || fail "--json should say ok true with 24 passing checks, got '$counts'"

# The report must match what the real commands say.
line() { grep -F "$(printf '%-26s' "$1") " <<<"$out" || fail "no '$1' line"; }
line "postgres version" | grep -qF "$(x psql --version)" || fail "postgres version differs from psql"
line "qdrant version" | grep -qF "$(x qdrant --version)" || fail "qdrant version differs"
line "node version" | grep -qF "$(x node --version)" || fail "node version differs"
line "nginx version" | grep -qF "$(x nginx -v 2>&1)" || fail "nginx version differs"
line "n8n memory cap" | grep -qE " [0-9]+ MB of 2500 MB$" || fail "memory cap should be 2500M"

# Disk and memory change between the status call and ours (the VM disk is shared and busy):
# allow 2 percentage points for df, and only check that memory is a plausible number.
near() {
  local d=$(($1 - $2))
  [ "${d#-}" -le 2 ]
}
pct() { grep -oE '[0-9]+% used' | head -1 | tr -dc 0-9; }
use="$(x df -Pk / | awk 'NR == 2 { print $5 }' | tr -dc 0-9)"
shown="$(line "disk /" | pct)"
near "$shown" "$use" || fail "disk use $shown% is more than 2 points from df ($use%)"
use="$(x df -Pi / | awk 'NR == 2 { print $5 }' | tr -dc 0-9)"
shown="$(line "inodes /" | pct)"
near "$shown" "$use" || fail "inode use $shown% is more than 2 points from df ($use%)"
mem="$(line "memory" | grep -oE '[0-9]+ MB available of [0-9]+ MB' || true)"
read -r avail _ _ _ total _ <<<"$mem"
[ -n "$mem" ] && [ "$avail" -gt 0 ] && [ "$avail" -le "$total" ] ||
  fail "memory line is not plausible: $(line memory)"

# Wait until ss shows a listener on exactly ADDR:PORT (a restarted service binds a bit later).
wait_listener() {
  for _ in $(seq 1 30); do
    x ss -Htln | awk '{ print $4 }' | grep -qxF "$1" && return 0
    sleep 0.5
  done
  fail "nothing listens on $1"
}

# --- b. negative cases ----------------------------------------------------------------------
# expect_fail LABEL "check name=detail substring"...: exit 1, exactly these checks fail.
expect_fail() {
  local label=$1
  shift
  run_status
  echo "== $label"
  grep -v '^OK' <<<"$out" || true
  [ "$code" -eq 1 ] || fail "$label: status exited $code, want 1"
  local spec check detail got
  for spec in "$@"; do
    check="${spec%%=*}"
    detail="${spec#*=}"
    got="$(grep -F "FAIL $(printf '%-26s' "$check") " <<<"$out" || true)"
    [ -n "$got" ] || fail "$label: '$check' should FAIL"
    grep -qF -- "$detail" <<<"$got" || fail "$label: '$check' should say '$detail', got: $got"
  done
  grep -q "^$# of 24 checks failed$" <<<"$out" || fail "$label: want exactly $# failed checks"
}

# Postgres: stop the real cluster unit; postgresql.service is a wrapper that stays active.
pg="$(x systemctl list-units --plain --no-legend 'postgresql@*' | awk '{ print $1 }' | head -1)"
[ -n "$pg" ] || fail "no postgresql@ cluster unit"
x systemctl stop "$pg"
[ "$(x systemctl is-active postgresql)" = "active" ] || fail "wrapper unit should stay active"
expect_fail "postgres stopped ($pg)" \
  "postgres ready=not accepting connections" "port 5432 (postgres)=not listening"
x systemctl start "$pg"
wait_healthy "after postgres"

x systemctl stop n8n
expect_fail "n8n stand-in stopped" \
  "service n8n=not active, enabled" "n8n readiness=no answer" "port 5678 (n8n)=not listening"
x systemctl start n8n
wait_healthy "after n8n stop"

# Listening on all interfaces, IPv4 only and then dual stack (n8n's own default is ::).
# A kernel without IPv6 cannot listen on ::, so that half is skipped there.
hosts="0.0.0.0"
if x test -e /proc/net/if_inet6; then
  hosts="0.0.0.0 ::"
else
  echo "  skipped: n8n stand-in on :: (this kernel has no IPv6)"
fi
x mkdir -p /etc/systemd/system/n8n.service.d
for host in $hosts; do
  x sh -c "printf '[Service]\nEnvironment=STANDIN_HOST=$host\n' \
    >/etc/systemd/system/n8n.service.d/e2e-exposed.conf"
  x systemctl daemon-reload
  x systemctl restart n8n
  [ "$host" = "::" ] && shown="*" || shown="$host"
  wait_listener "$shown:5678"
  expect_fail "n8n stand-in on $host" "port 5678 (n8n)=open on $shown, config says 127.0.0.1"
done
x rm /etc/systemd/system/n8n.service.d/e2e-exposed.conf
x systemctl daemon-reload
x systemctl restart n8n
wait_healthy "after n8n exposed"

x cp /etc/systemd/system/n8n.service /root/n8n.service.orig
x sed -i '/^MemoryMax=/d' /etc/systemd/system/n8n.service
x systemctl daemon-reload
expect_fail "MemoryMax removed" "n8n memory cap=no memory cap"
x cp /root/n8n.service.orig /etc/systemd/system/n8n.service
x systemctl daemon-reload
wait_healthy "after MemoryMax"

pkg=/usr/lib/node_modules/n8n/package.json
x cp "$pkg" /root/package.json.orig
x sed -i 's/"version": "2.49.9"/"version": "2.48.0"/' "$pkg"
expect_fail "installed version changed" "n8n version=2.48.0 installed, config says 2.49.9"
x cp /root/package.json.orig "$pkg"
wait_healthy "after version"

x systemctl stop nginx
expect_fail "nginx stopped" "service nginx=not active, enabled" \
  "port 80 (http)=not listening" "port 443 (https)=not listening"
x systemctl start nginx
wait_healthy "after nginx"

x systemctl disable --quiet n8nctl-backup.timer
expect_fail "backup timer disabled" "backup timer=not enabled"
x systemctl enable --quiet n8nctl-backup.timer
wait_healthy "after timer"

newest="$(x sh -c 'ls -d /var/backups/n8n/*_* | sort | tail -1')"
x cp "$newest/manifest.json" /root/manifest.json.orig
x sed -i 's/"status": "complete"/"status": "running"/' "$newest/manifest.json"
expect_fail "newest manifest incomplete" "newest backup=$(basename "$newest") is incomplete"
x cp /root/manifest.json.orig "$newest/manifest.json"
wait_healthy "after manifest"

# Not root: the backup folder (0700 root) cannot be listed, so only newest backup fails; the
# other 23 checks, the backup timer included, still pass. Exit 1, no stack trace.
run_status runuser -u e2euser --
echo "== as a non-root user"
echo "$out"
[ "$code" -eq 1 ] || fail "non-root: status exited $code, want 1"
# The error text is Node's (EACCES: permission denied, readdir ...), where Deno's said
# "Permission denied (os error 13)".
grep -qiE "^FAIL $(printf '%-26s' "newest backup") cannot check: .*permission denied" <<<"$out" ||
  fail "non-root: newest backup should fail with permission denied"
grep -qF "OK   $(printf '%-26s' "backup timer") enabled" <<<"$out" ||
  fail "non-root: backup timer should still be checked"
grep -q '^1 of 24 checks failed$' <<<"$out" || fail "non-root: want 24 checks, one failed"
! grep -qE '^\s+at |Uncaught|^error:' <<<"$out" || fail "non-root: printed an error or stack trace"

echo "e2e:ctl:full passed"

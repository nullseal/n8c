#!/usr/bin/env bash
# Switch e2e of `n8c ctl`: a host installed by n8nctl 0.5.1 moves to the n8c server binary.
# A real install (Postgres, Node.js, real n8n, qdrant; no nginx block) with the n8nctl binary
# in a systemd Ubuntu container, a backup made by n8nctl, then /usr/local/bin/n8c in place:
# `n8c ctl install` renames what n8nctl put on the host and restarts nothing, status passes,
# n8c's backups carry n8c's version, and `n8c ctl restore` restores the backup n8nctl made.
# Slow (about 10-20 minutes). Every container it starts is removed at the end (KEEP=1 keeps it
# after a failure).
#
# N8NCTL_BIN names an n8nctl 0.5.1 binary for this machine's CPU. Build it from n8nctl's
# repository, outside this one:
#   DENORT_BIN=<denort of this CPU> deno compile -A --target x86_64-unknown-linux-gnu \
#     --output /tmp/n8nctl-0.5.1/n8nctl src/main.ts
#
#   N8NCTL_BIN=/tmp/n8nctl-0.5.1/n8nctl npm run e2e:ctl:switch                 Ubuntu 24.04
#   N8NCTL_BIN=/tmp/n8nctl-0.5.1/n8nctl UBUNTU=22.04 npm run e2e:ctl:switch    Ubuntu 22.04
set -euo pipefail
cd "$(dirname "$0")/../../.."

ubuntu="${UBUNTU:-24.04}"
case "$(uname -m)" in
  arm64 | aarch64) arch=aarch64 ;;
  *) arch=x86_64 ;;
esac
qdrant_sum() {
  case "$1" in
    aarch64) echo 4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be ;;
    x86_64) echo 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67 ;;
  esac
}
SMTP_DUMMY='p w#1$x"y\z'
DIR=/var/backups/n8n
OLD_VERSION=0.5.1
# n8c's version, which backup manifests carry in their field n8cVersion.
version="$(node -p 'require("./package.json").version')"

if [ -z "${N8NCTL_BIN:-}" ] || [ ! -x "${N8NCTL_BIN:-}" ]; then
  echo "e2e:ctl:switch: set N8NCTL_BIN to an n8nctl $OLD_VERSION binary (see the top of $0)" >&2
  exit 2
fi

image="n8c-ctl-e2e-install:$ubuntu"
tag="n8c-ctl-e2e-switch-$$"
work="$(mktemp -d)"
containers=""
cleanup() {
  local code=$?
  if [ "${KEEP:-}" = 1 ] && [ "$code" -ne 0 ]; then
    echo "KEEP=1: containers left running:$containers" >&2
  else
    for c in $containers; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  fi
  rm -rf "$work"
}
trap cleanup EXIT

started=$SECONDS
phase() { echo "== [$(((SECONDS - started) / 60))m$(((SECONDS - started) % 60))s] $*"; }
fail() {
  echo "e2e:ctl:switch FAILED: $1" >&2
  exit 1
}

# --- build ------------------------------------------------------------------------------------
phase "build the n8c server binary for $arch and the Ubuntu $ubuntu image"
bash test/e2e-ctl/build.sh "$arch" "$work/n8c"
cp "$N8NCTL_BIN" "$work/n8nctl"
docker build -q --build-arg "UBUNTU=$ubuntu" -t "$image" test/e2e-ctl/install >/dev/null

# The install e2e config without its nginx block: n8n on 127.0.0.1, no nginx on the host.
awk '/^nginx:/ { skip = 1; next } skip && /^$/ { skip = 0 } skip { next } { print }' \
  test/e2e-ctl/install/config.yaml | sed "s/QDRANT_SHA256/$(qdrant_sum "$arch")/" >"$work/config.yaml"
grep -q '^nginx:' "$work/config.yaml" && fail "could not write the config"
printf '%s\n' "smtpPassword: '$SMTP_DUMMY'" >"$work/secrets.yaml"

# --- helpers ----------------------------------------------------------------------------------
x() {
  local c=$1
  shift
  docker exec "$c" "$@"
}

# run LABEL COMMAND...: run COMMAND in the container; its combined output in $out (and a copy
# in the container for the secret search), its exit code in $code.
out=""
code=0
run() {
  local label=$1
  shift
  set +e
  out="$(docker exec "$c" "$@" 2>&1 </dev/null)"
  code=$?
  set -e
  printf '%s\n' "$out" >"$work/$label.out"
  docker cp -q "$work/$label.out" "$c:/root/captured/$label.out"
}
old() {
  local label=$1
  shift
  run "$label" n8nctl "$@"
}
ctl() {
  local label=$1
  shift
  run "$label" n8c ctl "$@"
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

# Backup folder names in the container, oldest first.
backups() { x "$c" sh -c "ls $DIR | grep -E '^[0-9]{8}T[0-9]{6}Z_' || true"; }
# ps samples while a command runs, for the secret search: no secret on any command line.
watch_ps() { x "$c" sh -c 'echo $$ >/run/e2e-ps.pid; exec /usr/local/sbin/e2e-inspect watch-ps' & }
stop_ps() { x "$c" sh -c 'kill "$(cat /run/e2e-ps.pid)"' || true; wait || true; }
manifest() { x "$c" sed -n "s/^  \"$2\": \"\\(.*\\)\",\$/\\1/p" "$DIR/$1/manifest.json"; }

# --- boot -----------------------------------------------------------------------------------------
c="$tag-main"
containers="$containers $c"
phase "boot a systemd Ubuntu $ubuntu host with the n8nctl $OLD_VERSION binary"
docker run -d --name "$c" --hostname n8c-ctl-e2e --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$image" >/dev/null
state=""
for _ in $(seq 1 60); do
  state="$(x "$c" systemctl is-system-running 2>/dev/null || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
[ "$state" = "running" ] || fail "$c: systemd did not reach running (state: '${state:-none}')"
docker cp -q "$work/n8nctl" "$c:/usr/local/bin/n8nctl"
docker cp -q test/e2e-ctl/install/inspect.sh "$c:/usr/local/sbin/e2e-inspect"
docker cp -q test/e2e-ctl/backup/data.sh "$c:/usr/local/sbin/e2e-data"
x "$c" mkdir -p /etc/n8nctl /root/captured
docker cp -q "$work/secrets.yaml" "$c:/etc/n8nctl/secrets.yaml"
x "$c" sh -c 'chown root:root /etc/n8nctl/secrets.yaml && chmod 600 /etc/n8nctl/secrets.yaml'
docker cp -q "$work/config.yaml" "$c:/etc/n8nctl/config.yaml"
x "$c" test ! -e /usr/local/bin/n8c || fail "the image already has /usr/local/bin/n8c"
[ "$(x "$c" n8nctl --version)" = "$OLD_VERSION" ] ||
  fail "N8NCTL_BIN is not n8nctl $OLD_VERSION: $(x "$c" n8nctl --version 2>&1)"

# --- 1. n8nctl installs ---------------------------------------------------------------------------
phase "1. n8nctl $OLD_VERSION: install --yes (no nginx block)"
watch_ps
old install install --yes
stop_ps
grep -E '^(ERROR|FAIL|WARN|install:|all checks)' <<<"$out" | cut -c1-120
expect_code "n8nctl install" 0
has "n8nctl install" "WARN newest backup              no backups yet; the backup timer has not run"
x "$c" grep -qxF 'ExecStart=/usr/local/bin/n8nctl backup --config /etc/n8nctl/config.yaml' \
  /etc/systemd/system/n8nctl-backup.service || fail "n8nctl's backup service does not run n8nctl"

# --- 2. n8nctl backs up ---------------------------------------------------------------------------
phase "2. seed data; n8nctl backup"
x "$c" e2e-data seed || fail "seeding failed"
keysum="$(x "$c" e2e-data keysum)"
watch_ps
old old-backup backup
stop_ps
expect_code "n8nctl backup" 0
has "n8nctl backup" "backup complete: "
b0="$(backups | tail -1)"
[ -n "$b0" ] && [ "$(manifest "$b0" status)" = complete ] || fail "n8nctl wrote no complete backup"
[ "$(manifest "$b0" n8nctlVersion)" = "$OLD_VERSION" ] ||
  fail "n8nctl's manifest names version '$(manifest "$b0" n8nctlVersion)', not $OLD_VERSION"
echo "  ok   n8nctl wrote $b0 (n8nctlVersion $OLD_VERSION)"

# --- 3. the n8c binary --------------------------------------------------------------------------
phase "3. /usr/local/bin/n8c in place"
docker cp -q "$work/n8c" "$c:/usr/local/bin/n8c"
x "$c" sh -c 'chown root:root /usr/local/bin/n8c && chmod 755 /usr/local/bin/n8c'
[ "$(x "$c" n8c --version)" = "$version" ] || fail "n8c --version is not $version"

# --- 4. install: the rename -----------------------------------------------------------------------
STEPS="rename the backup timer
rename /etc/n8nctl
rename /var/lib/n8nctl
rename /var/log/n8nctl
remove the old lock file
n8n env file
qdrant env file
qdrant config
qdrant unit"
pids() { x "$c" sh -c 'for u in n8n qdrant "$(systemctl list-units --plain --no-legend "postgresql@*" | cut -d" " -f1)"; do systemctl show -P MainPID "$u"; done' | paste -sd' ' -; }

phase "4. n8c ctl install --dry-run: the rename, and the backup units that still run n8nctl"
ctl dry-run install --dry-run
expect_code "n8c ctl install --dry-run" 0
grep -E '^would ' <<<"$out" || true
would="$(grep -E '^would ' <<<"$out" | sed -E 's/^would ([^:]+): .*/\1/')"
[ "$would" = "$STEPS
backup timer units" ] || {
  echo "$out" >&2
  fail "the dry run lists other steps: $(echo "$would" | paste -sd, -)"
}
has "n8c ctl install --dry-run" "would backup timer units: /etc/systemd/system/n8nctl-backup.service differs from the config"
x "$c" grep -qxF 'ExecStart=/usr/local/bin/n8nctl backup --config /etc/n8nctl/config.yaml' \
  /etc/systemd/system/n8nctl-backup.service || fail "the dry run changed the backup service"

phase "4. n8c ctl install --yes applies it"
before="$(pids)"
watch_ps
ctl install install --yes
stop_ps
grep -E '^(apply|ERROR|FAIL|WARN|install:|all checks)' <<<"$out" | cut -c1-120
expect_code "n8c ctl install" 0
applied="$(grep -E '^apply ' <<<"$out" | sed -E 's/^apply ([^:]+): .*/\1/')"
[ "$applied" = "$STEPS" ] || {
  echo "$out" >&2
  fail "install applied other steps: $(echo "$applied" | paste -sd, -)"
}
grep -E '^FAIL' <<<"$out" && fail "n8c ctl install: a check failed"
[ "$(pids)" = "$before" ] || fail "the switch restarted a service"

# --- 5. checks ------------------------------------------------------------------------------------
phase "5a. the backup service runs n8c ctl backup"
x "$c" grep -qxF 'ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8c/config.yaml' \
  /etc/systemd/system/n8c-backup.service || fail "n8c-backup.service does not run n8c ctl backup"
x "$c" systemctl is-enabled --quiet n8c-backup.timer || fail "the backup timer is not enabled"
x "$c" systemctl is-active --quiet n8c-backup.timer || fail "the backup timer is not active"
echo "  ok   ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8c/config.yaml; timer enabled, active"
ctl install-again install --yes
expect_code "n8c ctl install again" 0
has "n8c ctl install again" "install: 0 steps applied"

phase "5b. n8c ctl status passes"
ctl status status
grep -v '^OK' <<<"$out" || true
expect_code "n8c ctl status" 0
has "n8c ctl status" "OK   newest backup              $b0, "

phase "5c. n8c ctl backup: the manifest carries n8c's version"
sleep 1
ctl backup backup
expect_code "n8c ctl backup" 0
has "n8c ctl backup" "backup complete: "
b1="$(backups | tail -1)"
[ "$b1" != "$b0" ] && [ "$(manifest "$b1" status)" = complete ] || fail "n8c wrote no complete backup"
[ "$(manifest "$b1" n8cVersion)" = "$version" ] ||
  fail "n8c's manifest names version '$(manifest "$b1" n8cVersion)', not $version"
echo "  ok   n8c wrote $b1 (n8cVersion $version)"
sleep 1
x "$c" systemctl start n8c-backup.service || {
  x "$c" journalctl -u n8c-backup --no-pager | tail -20 >&2
  fail "n8c-backup.service failed"
}
b2="$(backups | tail -1)"
[ "$b2" != "$b1" ] && [ "$(manifest "$b2" status)" = complete ] &&
  [ "$(manifest "$b2" n8cVersion)" = "$version" ] ||
  fail "the backup service wrote no complete backup of n8c $version"
echo "  ok   n8c-backup.service wrote $b2 with n8c $version"

phase "5d. n8c ctl restore restores the backup n8nctl made"
x "$c" e2e-data change
x "$c" e2e-data check >/dev/null 2>&1 && fail "the data did not change"
watch_ps
ctl restore restore "$b0" --yes
stop_ps
grep -E '^(run|ERROR|kept|restore|NOTE|FAIL|all checks)' <<<"$out" | cut -c1-140
expect_code "n8c ctl restore of n8nctl's backup" 0
has "n8c ctl restore of n8nctl's backup" "restore complete from $b0"
has "n8c ctl restore of n8nctl's backup" "all checks passed"
x "$c" e2e-data check || fail "the restored data is not all there"
[ "$(x "$c" e2e-data keysum)" = "$keysum" ] || fail "the encryption key changed"
ctl install-after-restore install --yes
expect_code "install after restore" 0
# The backup brought back n8n's env file with the old name in its comments.
has "install after restore" "install: 1 steps applied"
has "install after restore" "apply n8n env file: write /etc/n8n/n8n.env: only n8c's name in its comments changes"
ctl install-after-that install --yes
has "install after that" "install: 0 steps applied"
echo "  ok   n8nctl's backup restored by n8c; install afterwards writes one comment, then nothing"

# --- 6. secrets ---------------------------------------------------------------------------------
phase "6. no secret in any log, journal, output or ps line"
x "$c" /usr/local/sbin/e2e-inspect secrets || fail "secret checks failed (see above)"

phase "e2e:ctl:switch passed on Ubuntu $ubuntu ($arch)"

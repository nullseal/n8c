#!/usr/bin/env bash
# Upgrade e2e of `n8c ctl`: a real install of n8n 2.49.9 (no nginx block) in a systemd Ubuntu
# container, then upgrade refusals, a dry run, an upgrade to 2.50.16 with its backup and its
# database migration, the rollback point kept through pruning, a rollback, an upgrade whose
# terminal hangs up, Ctrl-C during the backup, an npm that cannot reach its registry, and the
# secret search. Slow (about 30 minutes: each npm install of n8n takes 2 to 3 minutes). Every
# container it starts is removed at the end (KEEP=1 keeps it after a failure).
#
#   npm run e2e:ctl:upgrade                 Ubuntu 24.04
#   UBUNTU=22.04 npm run e2e:ctl:upgrade    Ubuntu 22.04
set -euo pipefail
cd "$(dirname "$0")/../../.."

FROM=2.49.9
TO=2.50.16
# A database migration that 2.50.16 brings and 2.49.9 does not have.
MIGRATION=CreateAgentExecutionStatisticsDelta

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
LOGS=/var/log/n8nctl

image="n8c-ctl-e2e-install:$ubuntu"
tag="n8c-ctl-e2e-upgrade-$$"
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
  echo "e2e:ctl:upgrade FAILED: $1" >&2
  exit 1
}

# --- build ------------------------------------------------------------------------------------
phase "build the n8c server binary for $arch and the Ubuntu $ubuntu image"
bash test/e2e-ctl/build.sh "$arch" "$work/n8c"
docker build -q --build-arg "UBUNTU=$ubuntu" -t "$image" test/e2e-ctl/install >/dev/null

# The install e2e config without its nginx block: n8n on 127.0.0.1, no nginx on the host.
awk '/^nginx:/ { skip = 1; next } skip && /^$/ { skip = 0 } skip { next } { print }' \
  test/e2e-ctl/install/config.yaml | sed "s/QDRANT_SHA256/$(qdrant_sum "$arch")/" >"$work/config.yaml"
grep -q '^nginx:' "$work/config.yaml" && fail "could not write the config"
grep -q "^  version: $FROM\$" "$work/config.yaml" || fail "the config does not pin n8n $FROM"
printf '%s\n' "smtpPassword: '$SMTP_DUMMY'" >"$work/secrets.yaml"

# --- helpers ----------------------------------------------------------------------------------
x() {
  local c=$1
  shift
  docker exec "$c" "$@"
}

c="$tag-main"
containers="$c"
docker run -d --name "$c" --hostname n8c-ctl-e2e --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$image" >/dev/null
state=""
for _ in $(seq 1 60); do
  state="$(x "$c" systemctl is-system-running 2>/dev/null || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
[ "$state" = "running" ] || fail "systemd did not reach running (state: '${state:-none}')"
docker cp -q "$work/n8c" "$c:/usr/local/bin/n8c"
docker cp -q test/e2e-ctl/install/inspect.sh "$c:/usr/local/sbin/e2e-inspect"
docker cp -q test/e2e-ctl/backup/data.sh "$c:/usr/local/sbin/e2e-data"
x "$c" mkdir -p /etc/n8nctl /root/captured
docker cp -q "$work/secrets.yaml" "$c:/etc/n8nctl/secrets.yaml"
x "$c" sh -c 'chown root:root /etc/n8nctl/secrets.yaml && chmod 600 /etc/n8nctl/secrets.yaml'
docker cp -q "$work/config.yaml" "$c:/etc/n8nctl/config.yaml"

# ctl LABEL ARGS...: run `n8c ctl ARGS`; its combined output in $out (and a copy in the
# container for the secret search), its exit code in $code.
out=""
code=0
ctl() {
  local label=$1
  shift
  set +e
  out="$(docker exec "$c" n8c ctl "$@" 2>&1 </dev/null)"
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
show() { grep -E '^(run|ERROR|NOTE|WARN|kept|upgrade|rollback|backup|pruned|stopping|FAIL|all checks)' <<<"$out" | cut -c1-150 | sed 's/^/  /'; }

installed() { x "$c" node -p "require('/usr/lib/node_modules/n8n/package.json').version"; }
ready() { x "$c" curl -sf -o /dev/null --max-time 5 http://127.0.0.1:5678/healthz/readiness; }
wait_ready() {
  for _ in $(seq 1 180); do ready && return 0 || sleep 2; done
  fail "n8n did not become ready"
}
lock_free() { x "$c" flock -n /run/n8nctl.lock true || fail "the lock is still held"; }
# from to backup result rolledBackAt (or "none")
last_upgrade() {
  x "$c" node -p "const u = require('/var/lib/n8nctl/state.json').lastUpgrade;
    u ? [u.from, u.to, u.backup, u.result, u.rolledBackAt ? 'rolled-back' : '-'].join(' ') : 'none'"
}
backups() { x "$c" sh -c "ls $DIR | grep -E '^[0-9]{8}T[0-9]{6}Z_' || true"; }
manifest_status() { x "$c" sed -n 's/^  "status": "\(.*\)",$/\1/p' "$DIR/$1/manifest.json"; }
migrated() { x "$c" e2e-data sql "SELECT name FROM migrations" | grep -c "^$MIGRATION" || true; }
watch_ps() { x "$c" sh -c 'echo $$ >/run/e2e-ps.pid; exec /usr/local/sbin/e2e-inspect watch-ps' & }
stop_ps() { x "$c" sh -c 'kill "$(cat /run/e2e-ps.pid)"' || true; wait || true; }
# Everything a refused or dry run must not change.
host_state() {
  x "$c" sh -c "e2e-data dbs; e2e-data rows; ls -a /etc/n8n /var/lib/n8n /var/lib/qdrant $DIR
    sha256sum /etc/n8nctl/config.yaml /var/lib/n8nctl/state.json /usr/lib/node_modules/n8n/package.json
    stat -c '%U:%G %a' /etc/n8nctl/config.yaml; node --version; systemctl is-active n8n qdrant || true"
}
newest_log() { x "$c" sh -c "ls -t $LOGS/*-$1.log | head -1"; }
# Waits in the container until the newest log of a run of `$1` that is not in `$2` shows `$3`,
# then runs `$4` there at once.
when_log() {
  x "$c" sh -c "
    for _ in \$(seq 1 3000); do
      f=\$(ls -t $LOGS/*-$1.log 2>/dev/null | head -1)
      if [ -n \"\$f\" ] && ! printf '%s\n' \"$2\" | grep -qxF \"\$(basename \"\$f\")\" &&
        grep -qF '$3' \"\$f\"; then $4; exit 0; fi
      sleep 0.05
    done
    exit 1"
}

# --- install --------------------------------------------------------------------------------------
phase "install n8n $FROM --yes (no nginx block)"
watch_ps "$c"
ctl install install --yes
stop_ps "$c"
expect_code "install" 0
[ "$(installed)" = "$FROM" ] || fail "install put n8n $(installed) in place"

# --- 1. refusals --------------------------------------------------------------------------------
phase "1. refusals change nothing"
before="$(host_state)"
refused() {
  local label=$1 want_code=$2 want=$3
  shift 3
  ctl "$label" "$@"
  expect_code "$label" "$want_code"
  has "$label" "$want"
  [ "$want_code" -ne 1 ] || has "$label" "stopped before changing anything"
  [ "$(host_state)" = "$before" ] || fail "$label: the refused run changed the host"
  [ -z "$(backups)" ] || fail "$label: a refused run made a backup folder"
  echo "  ok   $label"
}
refused installed-version 1 "ERROR preflight: n8n $FROM is installed already" upgrade "$FROM" --yes
refused older 1 "n8n 2.48.8 is older than the installed $FROM" upgrade 2.48.8 --yes
refused major 1 "run again with --allow-major" upgrade 3.0.0 --yes
refused not-in-registry 1 "ERROR preflight: n8n 2.99.99 is not in the npm registry" \
  upgrade 2.99.99 --allow-major --yes
refused latest 2 "VERSION must be an exact version like 2.50.16" upgrade latest --yes
refused no-yes 2 "stdin is not a terminal; pass --yes" upgrade "$TO"
refused no-upgrade-recorded 1 "ERROR preflight: no upgrade is recorded on this host" rollback --yes
x "$c" sh -c 'sed -i "s/^MemoryMax=.*/MemoryMax=3G/" /etc/systemd/system/n8n.service && systemctl daemon-reload'
before="$(host_state)"
refused unit-changed 1 "the host does not match the config; run \`n8c ctl install\` first" \
  upgrade "$TO" --yes
has unit-changed 'install step "n8n unit'
ctl install-unit install --yes
expect_code "install that puts the unit back" 0
grep -qE '^install: [1-9][0-9]* steps applied' <<<"$out" || fail "install did not put the unit back"

# --- 2. dry run ------------------------------------------------------------------------------------
phase "2. upgrade --dry-run changes nothing, takes no lock and writes no log"
docker exec -d "$c" flock -o /run/n8nctl.lock sleep 300
sleep 1
x "$c" flock -n /run/n8nctl.lock true 2>/dev/null && fail "the test could not hold the lock"
before="$(host_state)"
logs="$(x "$c" ls $LOGS)"
ctl up-dry upgrade "$TO" --dry-run
expect_code "upgrade dry run" 0
has "upgrade dry run" "would n8n: npm install -g n8n@$TO"
has "upgrade dry run" "would config: n8n.version $TO in /etc/n8nctl/config.yaml"
has "upgrade dry run" "dry run: nothing changed"
[ "$(host_state)" = "$before" ] || fail "the dry run changed the host"
[ "$(x "$c" ls $LOGS)" = "$logs" ] || fail "the dry run wrote a log"
x "$c" pkill -f 'flock -o /run/n8nctl.lock'
lock_free
echo "  ok   nothing changed, no log, ran while another process held the lock"

# --- 3. the upgrade -------------------------------------------------------------------------------
phase "3. seed data, then upgrade $TO --yes"
x "$c" e2e-data seed >/dev/null || fail "seeding failed"
x "$c" cp -p /etc/n8nctl/config.yaml /root/config.before
keysum="$(x "$c" e2e-data keysum)"
[ "$(migrated)" = 0 ] || fail "n8n $FROM has the $MIGRATION migration already"
watch_ps "$c"
ctl upgrade upgrade "$TO" --yes
stop_ps "$c"
show
expect_code "upgrade" 0
has "upgrade" "upgrade complete: n8n $TO (was $FROM); backup "
has "upgrade" "if the connection drops, the run goes on; follow it with: sudo tail -f $LOGS/"
has "upgrade" "all checks passed"
[ "$(installed)" = "$TO" ] || fail "n8n $(installed) is installed after the upgrade"
ready || fail "n8n is not ready after the upgrade"
[ "$(migrated)" = 1 ] || fail "the $MIGRATION migration did not run"
diff="$(x "$c" sh -c 'diff /root/config.before /etc/n8nctl/config.yaml | grep "^[<>]"' || true)"
[ "$diff" = "$(printf '<   version: %s\n>   version: %s' "$FROM" "$TO")" ] ||
  fail "the config changed in more than the version line: $diff"
[ "$(x "$c" stat -c '%U:%G %a' /etc/n8nctl/config.yaml)" = "$(x "$c" stat -c '%U:%G %a' /root/config.before)" ] ||
  fail "the config's owner or mode changed"
up1="$(backups | tail -1)"
case "$up1" in *_"$FROM") ;; *) fail "the upgrade's backup is $up1" ;; esac
[ "$(manifest_status "$up1")" = complete ] || fail "the upgrade's backup is not complete"
x "$c" grep -q '"n8nRunning": false' "$DIR/$up1/manifest.json" || fail "n8nRunning is not false"
[ "$(last_upgrade)" = "$FROM $TO $up1 complete -" ] || fail "lastUpgrade is $(last_upgrade)"
[ "$(x "$c" e2e-data keysum)" = "$keysum" ] || fail "the encryption key changed"
x "$c" e2e-data check >/dev/null || fail "the seeded data is not all there"
lock_free
ctl install-after-upgrade install --yes
has "install after the upgrade" "install: 0 steps applied"
ctl status-after-upgrade status
expect_code "status after the upgrade" 0
echo "  ok   n8n $TO ready, migrated; one config line changed; backup $up1; key and data kept"

# --- 4. retention ------------------------------------------------------------------------------------
phase "4. keep 1: two backups leave the upgrade's backup in place"
x "$c" e2e-data sql "INSERT INTO e2e_marker VALUES ('after-upgrade')"
x "$c" sed -i 's/^  keep: 7$/  keep: 1/' /etc/n8nctl/config.yaml
sleep 1
ctl backup-keep1-a backup
expect_code "first backup with keep 1" 0
has "first backup with keep 1" "kept $up1 (the backup of the last upgrade; rollback uses it)"
k1="$(backups | tail -1)"
sleep 1
ctl backup-keep1-b backup
expect_code "second backup with keep 1" 0
has "second backup with keep 1" "kept $up1 (the backup of the last upgrade; rollback uses it)"
has "second backup with keep 1" "pruned $k1 (more than backup.keep 1)"
k2="$(backups | tail -1)"
[ "$(backups | paste -sd' ' -)" = "$up1 $k2" ] || fail "after pruning: $(backups | paste -sd' ' -)"
x "$c" sed -i 's/^  keep: 1$/  keep: 7/' /etc/n8nctl/config.yaml
echo "  ok   $up1 kept beyond keep 1; $k1 pruned"

# --- 5. the rollback ---------------------------------------------------------------------------------
phase "5. rollback --dry-run, then rollback --yes"
before="$(host_state)"
ctl rollback-dry rollback --dry-run
expect_code "rollback dry run" 0
has "rollback dry run" "rollback to n8n $FROM from $up1"
has "rollback dry run" "NOTE $up1 was taken at "
has "rollback dry run" "would n8n: npm install -g n8n@$FROM"
[ "$(host_state)" = "$before" ] || fail "the rollback dry run changed the host"
watch_ps "$c"
ctl rollback rollback --yes
stop_ps "$c"
show
expect_code "rollback" 0
has "rollback" "rollback complete: n8n $FROM from $up1"
has "rollback" "kept  the old database as n8n_pre_restore_"
has "rollback" "all checks passed"
[ "$(installed)" = "$FROM" ] || fail "n8n $(installed) is installed after the rollback"
ready || fail "n8n is not ready after the rollback"
x "$c" cmp -s /root/config.before /etc/n8nctl/config.yaml || fail "the config is not as before the upgrade"
[ "$(migrated)" = 0 ] || fail "the $MIGRATION migration is still there"
[ "$(x "$c" e2e-data rows)" = 3 ] || fail "the row added after the upgrade is still there"
x "$c" e2e-data check >/dev/null || fail "the data of the backup is not all there"
[ "$(x "$c" e2e-data keysum)" = "$keysum" ] || fail "the encryption key changed"
[ "$(last_upgrade)" = "$FROM $TO $up1 complete rolled-back" ] || fail "lastUpgrade is $(last_upgrade)"
lock_free
ctl install-after-rollback install --yes
has "install after the rollback" "install: 0 steps applied"
ctl status-after-rollback status
expect_code "status after the rollback" 0
echo "  ok   n8n $FROM ready on the data of $up1; config as before; install applies nothing"

# --- 6. a dropped session -------------------------------------------------------------------------------
phase "6. upgrade in a terminal that hangs up during the backup: the run goes on"
logs="$(x "$c" ls $LOGS)"
watch_ps "$c"
docker exec -d "$c" script -qfec "n8c ctl upgrade $TO --yes" /root/captured/hangup.typescript
when_log upgrade "$logs" "run   postgres: db.dump" "pkill -KILL -x script" ||
  fail "the upgrade under script never reached the dump"
# The process of the server binary is named n8c.
for _ in $(seq 1 900); do x "$c" pgrep -x n8c >/dev/null || break; sleep 2; done
stop_ps "$c"
x "$c" pgrep -x n8c >/dev/null && fail "the upgrade is still running after 30 minutes"
log="$(newest_log upgrade)"
out="$(x "$c" cut -d' ' -f2- "$log")" # without the time stamps
show
has "upgrade after a hangup" "upgrade complete: n8n $TO (was $FROM)"
has "upgrade after a hangup" "all checks passed"
grep -q '^ERROR' <<<"$out" && fail "the upgrade after a hangup logged an error"
x "$c" grep -qF "run   postgres: db.dump" /root/captured/hangup.typescript ||
  fail "the terminal did not show the run before it hung up"
x "$c" grep -qF "upgrade complete" /root/captured/hangup.typescript &&
  fail "the terminal still got lines after it hung up"
[ "$(installed)" = "$TO" ] || fail "n8n $(installed) is installed after the upgrade"
ready || fail "n8n is not ready after the upgrade"
lock_free
up2="$(last_upgrade | cut -d' ' -f3)"
echo "  ok   the run finished after the hangup: n8n $TO ready, lock free, backup $up2"
ctl rollback-2 rollback --yes
expect_code "rollback after the hangup test" 0
has "rollback after the hangup test" "rollback complete: n8n $FROM from $up2"

# --- 7. Ctrl-C -------------------------------------------------------------------------------------------
phase "7. SIGINT during the backup: the run stops before the next action, nothing changed"
# A big table makes the dump take some seconds, so the signal lands while it runs.
x "$c" e2e-data sql "CREATE TABLE e2e_big AS SELECT g, md5(random()::text) || md5(random()::text) AS v FROM generate_series(1, 1500000) g"
before_last="$(last_upgrade)"
logs="$(x "$c" ls $LOGS)"
set +e
docker exec "$c" n8c ctl upgrade "$TO" --yes >"$work/ctrl-c.out" 2>&1 </dev/null &
run=$!
when_log upgrade "$logs" "run   postgres: db.dump" "pkill -INT -x n8c"
signalled=$?
wait "$run"
code=$?
set -e
[ "$signalled" -eq 0 ] || fail "the upgrade never reached the dump"
out="$(cat "$work/ctrl-c.out")"
docker cp -q "$work/ctrl-c.out" "$c:/root/captured/ctrl-c.out"
show
expect_code "upgrade stopped by SIGINT" 1
has "upgrade stopped by SIGINT" 'ERROR stopping after "postgres: db.dump" finishes; the host is left consistent'
has "upgrade stopped by SIGINT" 'ERROR upgrade failed at "n8n files: etc-n8n.tar.gz, var-lib-n8n.tar.gz": stopped by SIGINT before this action'
has "upgrade stopped by SIGINT" "ERROR nothing was changed; n8n was started again"
has "upgrade stopped by SIGINT" "ERROR backup incomplete: $DIR/"
cut="$(backups | tail -1)"
[ "$(manifest_status "$cut")" = incomplete ] || fail "the stopped backup is not marked incomplete"
[ "$(installed)" = "$FROM" ] || fail "n8n $(installed) is installed after the stop"
wait_ready
[ "$(last_upgrade)" = "$before_last" ] || fail "the stopped upgrade changed lastUpgrade"
lock_free
x "$c" e2e-data sql "DROP TABLE e2e_big"
echo "  ok   stopped after the dump; n8n $FROM runs again; $cut is incomplete"

# --- 8. npm cannot reach its registry -------------------------------------------------------------------
phase "8. npm fails after the backup: n8n $FROM is started again"
x "$c" sh -c 'printf "registry=http://127.0.0.1:9/\nfetch-retries=0\n" >/root/.npmrc'
ctl npm-fails upgrade "$TO" --yes
x "$c" rm /root/.npmrc
show
expect_code "upgrade whose npm fails" 1
has "upgrade whose npm fails" "ERROR upgrade failed at \"n8n: npm install -g n8n@$TO\""
has "upgrade whose npm fails" "ERROR n8n $FROM is unchanged; what changed: the backup "
has "upgrade whose npm fails" "n8n was started again"
[ "$(installed)" = "$FROM" ] || fail "n8n $(installed) is installed after the npm failure"
wait_ready
up3="$(last_upgrade | cut -d' ' -f3)"
[ "$(last_upgrade)" = "$FROM $TO $up3 failed -" ] || fail "lastUpgrade is $(last_upgrade)"
x "$c" grep -q "^  version: $FROM\$" /etc/n8nctl/config.yaml || fail "the config changed"
ctl status-after-npm status
expect_code "status after the npm failure" 0
ctl rollback-3 rollback --yes
expect_code "rollback to the failed upgrade's backup" 0
has "rollback to the failed upgrade's backup" "rollback complete: n8n $FROM from $up3"
grep -q "npm install" <<<"$out" && fail "the rollback reinstalled the same version"
echo "  ok   n8n $FROM ran again; status passes; its backup restores without npm"

# --- 9. secrets ----------------------------------------------------------------------------------------
phase "9. no secret in any log, journal, output or ps line"
x "$c" /usr/local/sbin/e2e-inspect secrets || fail "secret checks failed (see above)"

phase "e2e:ctl:upgrade passed on Ubuntu $ubuntu ($arch)"

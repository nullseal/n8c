#!/usr/bin/env bash
# Rename e2e of `n8c ctl`: a host that the released n8c 0.11.0 installed, with the names n8nctl, gets this
# n8c. A real install (Postgres, Node.js, n8n, qdrant with its web UI, nginx, the backup timer) in a systemd
# Ubuntu container, real data in n8n, a backup by 0.11.0. Copies of that host, each a container of its own,
# then go through one scenario each:
#   main        every command on the old names; the rename; status, backup, restore of 0.11.0's backup and of
#               a new one, upgrade and rollback on the new names; a second install
#   kill-1..8   the rename killed after one of its changes: every command works, the next install ends it
#   slots       a schedule of every minute through killed renames: no slot is lost, none started twice
#   refusals    both names at once; a restore of 0.11.0 that was cut off; a hold left behind
#   back        the way back to 0.11.0 as docs/ctl/install.md has it, and the rename once more
#   back-cut    the same way back after a rename that was cut off
#   unrenamed   0.11.0 put back on a host that was never renamed: it keeps and reads this n8c's backups
# Slow (about 25 minutes). Every container and image it makes is removed at the end (KEEP=1 keeps the
# containers after a failure).
#
#   npm run e2e:ctl:rename                       Ubuntu 24.04
#   UBUNTU=22.04 npm run e2e:ctl:rename          Ubuntu 22.04
#   ONLY="back slots" npm run e2e:ctl:rename     only these scenarios
#   OLD_DIR=<folder>                             has n8c-linux-<arch> and SHA256SUMS of the release v0.11.0;
#                                                without it they are downloaded
#   JOBS=3                                       scenarios that run at a time
#   BASE=<image>                                 the host that 0.11.0 installed: taken when the image is there,
#                                                else made and kept, for the next run
set -euo pipefail
cd "$(dirname "$0")/../../.."

OLD=0.11.0
FROM=2.49.9
TO=2.50.16
DIR=/var/backups/n8n
SMTP_DUMMY='p w#1$x"y\z'
ubuntu="${UBUNTU:-24.04}"
version="$(node -p 'require("./package.json").version')"
case "$(uname -m)" in
  arm64 | aarch64) arch=aarch64 qdrant_sum=4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be ;;
  *) arch=x86_64 qdrant_sum=4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67 ;;
esac
webui_sum="$(sed -n 's/^webui_sum=//p' test/e2e-ctl/install/run.sh)"
ALL="main kill-1 kill-2 kill-3 kill-4 kill-5 kill-6 kill-7 kill-8 slots refusals back back-cut unrenamed"

image="n8c-ctl-e2e-install:$ubuntu"
tag="n8c-ctl-e2e-rename-$$"
base="${BASE:-$tag:base}"
work="$(mktemp -d)"
cleanup() {
  local code=$?
  if [ "${KEEP:-}" = 1 ] && [ "$code" -ne 0 ]; then
    echo "KEEP=1: the containers $tag-* are left running" >&2
  else
    docker ps -aq --filter "name=^$tag-" | xargs -r docker rm -f >/dev/null 2>&1 || true
    [ -n "${BASE:-}" ] || docker rmi -f "$base" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

started=$SECONDS
scenario=setup
phase() { echo "== [$(((SECONDS - started) / 60))m$(((SECONDS - started) % 60))s] $scenario: $*"; }
ok() { echo "  ok   $scenario: $*"; }
fail() {
  echo "e2e:ctl:rename FAILED: $scenario: $1" >&2
  exit 1
}

# --- build ------------------------------------------------------------------------------------
phase "the released $OLD, this n8c for $arch, the Ubuntu $ubuntu image"
old_dir="${OLD_DIR:-$work/old}"
if [ -z "${OLD_DIR:-}" ]; then
  mkdir "$old_dir"
  for f in "n8c-linux-$arch" SHA256SUMS; do
    curl -fsSL --retry 3 -o "$old_dir/$f" "https://github.com/nullseal/n8c/releases/download/v$OLD/$f"
  done
fi
(cd "$old_dir" && grep " n8c-linux-$arch\$" SHA256SUMS | sha256sum -c --quiet -) || fail "the $OLD binary is not the released one"
install -m 755 "$old_dir/n8c-linux-$arch" "$work/n8c-old"
bash test/e2e-ctl/build.sh "$arch" "$work/n8c"
docker build -q --build-arg "UBUNTU=$ubuntu" -t "$image" test/e2e-ctl/install >/dev/null
awk -v sum="$webui_sum" '{ print } /^  grpcPort: 6334$/ {
  print "  webUi:"; print "    version: 0.2.12"; print "    sha256: \"" sum "\"" }' test/e2e-ctl/install/config.yaml |
  sed "s/QDRANT_SHA256/$qdrant_sum/" >"$work/config.yaml"
printf '%s\n' "smtpPassword: '$SMTP_DUMMY'" >"$work/secrets.yaml"
(
  umask 077
  printf 'ownerPassword=Owner-%s-9z\ncredentialValue=cred-%s\n' "$(openssl rand -hex 12)" "$(openssl rand -hex 12)" >"$work/markers"
)
# The shell lines of the guide's section "The way back", as an operator pastes them.
awk '/^### The way back/ { on = 1 } on && /^```$/ { exit } on && code { print } on && /^```bash$/ { code = 1 }' \
  docs/ctl/install.md >"$work/way-back.sh"
grep -q 'mv -T /etc/n8c /etc/n8nctl' "$work/way-back.sh" || fail "docs/ctl/install.md has no way back"

# --- helpers ----------------------------------------------------------------------------------
c=""
x() { docker exec "$c" "$@"; }
q() { docker exec "$c" sh -c "$1"; }

boot() { # IMAGE NAME: a systemd host of its own; n8n is ready when it has one
  c="$tag-$2"
  # A folder of an image cannot be renamed on overlayfs (EXDEV). So a copy of the host first makes those that
  # n8c renames anew, as they are on a disk; `main` also npm's, which upgrade replaces.
  local anew="/etc/n8nctl /var/lib/n8nctl /var/log/n8nctl /etc/n8n /var/lib/n8n /var/lib/qdrant"
  [ "$2" != main ] || anew="$anew /usr/lib/node_modules/n8n"
  docker run -d --name "$c" --hostname n8c-ctl-e2e --privileged --cgroupns=host \
    -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$1" bash -c "
      if [ -d /etc/n8nctl ] && [ ! -e /root/anew ]; then
        for d in $anew; do cp -a \$d \$d.anew && rm -rf \$d && mv \$d.anew \$d; done
        touch /root/anew
      fi
      exec /sbin/init" >/dev/null
  running
}
running() {
  local state=""
  for _ in $(seq 1 120); do
    state="$(x systemctl is-system-running 2>/dev/null || true)"
    case "$state" in running | degraded) return ;; esac
    sleep 1
  done
  fail "systemd did not get up (state: '${state:-none}')"
}
ready() {
  for _ in $(seq 1 180); do
    x curl -sf -o /dev/null --max-time 5 http://127.0.0.1:5678/healthz/readiness && return
    sleep 1
  done
  fail "n8n did not get ready"
}
binary() { # old|new
  docker cp -q "$work/$([ "$1" = old ] && echo n8c-old || echo n8c)" "$c:/usr/local/bin/n8c.new"
  q 'chown root:root /usr/local/bin/n8c.new && chmod 755 /usr/local/bin/n8c.new && mv /usr/local/bin/n8c.new /usr/local/bin/n8c'
}

out=""
code=0
# ctl CODE ARGS...: runs `n8c ctl ARGS`, wants the exit code CODE (any: -); the output is in $out.
n=0
ctl() {
  local want=$1
  shift
  n=$((n + 1))
  set +e
  out="$(docker exec "$c" n8c ctl "$@" 2>&1 </dev/null)"
  code=$?
  set -e
  printf '%s\n' "$out" >"$work/$scenario.$n.out"
  docker cp -q "$work/$scenario.$n.out" "$c:/root/captured/$scenario.$n.out"
  [ "$want" = - ] || [ "$code" -eq "$want" ] || {
    echo "$out" >&2
    fail "n8c ctl $*: exit $code, want $want"
  }
}
has() { grep -qF -- "$1" <<<"$out" || {
  echo "$out" >&2
  fail "the output lacks '$1'"
}; }
hasnt() { ! grep -qE -- "$1" <<<"$out" || {
  echo "$out" >&2
  fail "the output has '$1'"
}; }
backups() { q "ls $DIR | grep -E '^[0-9]{8}T[0-9]{6}Z_' || true"; }
newest() { backups | tail -1; }
field() { x sed -n "s/^  \"$2\": \"\\(.*\\)\",\$/\\1/p" "$DIR/$1/manifest.json"; }
data() { x e2e-data check >/dev/null && x node /usr/local/lib/e2e/data.mjs check >/dev/null || fail "$1: the data is not all there"; }
one_timer() { # WHAT WANTED: exactly that timer runs
  [ "$(x e2e-rename timers)" = "$2" ] || fail "$1: the active timers are '$(x e2e-rename timers | paste -sd' ' -)', want $2"
}
renamed() { # the host is as docs/ctl/install.md says after the rename
  x e2e-rename old || fail "an old name is left"
  one_timer "after the rename" n8c-backup.timer
  x systemctl is-enabled --quiet n8c-backup.timer || fail "the timer is not enabled"
  q 'grep -qxF "OnCalendar=*-*-* 02:30:00" /etc/systemd/system/n8c-backup.timer &&
    grep -qxF "ExecStart=/usr/local/bin/n8c ctl backup --config /etc/n8c/config.yaml" /etc/systemd/system/n8c-backup.service &&
    ls /etc/postgresql/*/main/pg_hba.conf.n8nctl-orig /usr/local/share/qdrant-web-ui/0.2.12/.n8nctl-web-ui >/dev/null &&
    ! ls /etc/postgresql/*/main/pg_hba.conf.n8c-orig 2>/dev/null' || fail "the units or the kept files are not as expected"
  ctl 0 install --yes
  has "install: 0 steps applied"
}

# --- the scenarios --------------------------------------------------------------------------------
STEPS="rename the backup timer
rename /etc/n8nctl
rename /var/lib/n8nctl
rename /var/log/n8nctl
remove the old lock file
n8n env file
qdrant env file
qdrant config
qdrant unit
nginx vhost n8n"

s_main() {
  phase "every command but install on the old names"
  x sh -c 'echo $$ >/run/e2e-ps.pid; exec /usr/local/sbin/e2e-inspect watch-ps' &
  local pids b0 b1 b2 next
  b0="$(newest)"
  pids="$(x e2e-rename pids)"
  ctl 0 status
  has "WARN old names"
  has "the next \`sudo n8c ctl install\` renames them to n8c's"
  has "all checks passed, 1 warning"
  ctl 0 status --json
  ctl 0 discover
  ctl - export --dry-run
  ctl 0 adopt --dry-run
  has "already managed by n8c ctl"
  ctl 0 backup --config /etc/n8nctl/config.yaml
  b1="$(newest)"
  [ "$b1" != "$b0" ] && [ "$(field "$b1" n8cVersion)" = "$version" ] || fail "no new backup with n8cVersion"
  sleep 1
  x systemctl start n8nctl-backup.service || fail "the old timer's service fails with this n8c"
  [ "$(newest)" != "$b1" ] || fail "the old timer's service wrote no backup"
  [ "$(x e2e-rename pids)" = "$pids" ] || fail "a service was restarted"
  x e2e-data change
  ctl 0 restore "$b0" --yes
  has "all checks passed"
  data "restore of $b0 on the old names"
  ctl 0 upgrade "$TO" --yes
  has "config: n8n.version $TO in /etc/n8nctl/config.yaml"
  has "follow it with: sudo tail -f /var/log/n8nctl/"
  ctl 0 rollback --yes
  has "rollback complete: n8n $FROM from "
  data "rollback on the old names"
  x e2e-rename new || fail "a command other than install made a new name"
  ok "status, discover, adopt, backup, the timer's service, restore, upgrade and rollback work there"

  phase "install --dry-run lists the rename and changes nothing"
  pids="$(x e2e-rename pids)"
  next="$(x systemctl show -P NextElapseUSecRealtime n8nctl-backup.timer)"
  ctl 0 install --dry-run
  [ "$(sed -nE 's/^would ([^:]+): .*/\1/p' <<<"$out")" = "$STEPS" ] || {
    echo "$out" >&2
    fail "the dry run lists other steps"
  }
  grep '^would ' <<<"$out" | sed 's/^/  /'
  x e2e-rename new || fail "the dry run made a new name"
  one_timer "after the dry run" n8nctl-backup.timer

  phase "install --yes"
  ctl 0 install --yes
  [ "$(sed -nE 's/^apply ([^:]+): .*/\1/p' <<<"$out" | grep -vx 'nginx running')" = "$STEPS" ] || {
    echo "$out" >&2
    fail "install applied other steps"
  }
  has "all checks passed"
  hasnt "old names"
  [ "$(x e2e-rename pids)" = "$pids" ] || fail "a service was restarted: $pids, now $(x e2e-rename pids)"
  [ "$(x systemctl show -P NextElapseUSecRealtime n8c-backup.timer)" = "$next" ] || fail "the timer's next slot changed"
  renamed
  ok "all moved; n8n, qdrant, Postgres and nginx keep their process IDs; next backup $next"

  phase "the commands on the new names"
  ctl 0 status
  sleep 1
  ctl 0 backup
  b2="$(newest)"
  sleep 1
  x systemctl start n8c-backup.service || fail "n8c-backup.service failed"
  [ "$(newest)" != "$b2" ] || fail "n8c-backup.service wrote no backup"
  ctl 2 status --config /etc/n8nctl/config.yaml
  has "install moved it to /etc/n8c/config.yaml"
  local b
  for b in "$b0" "$b2"; do
    x e2e-data change
    ctl 0 restore "$b" --yes
    has "restore complete from $b"
    data "restore of $b"
  done
  ctl 0 upgrade "$TO" --yes
  ctl 0 rollback --yes
  data "rollback"
  ctl 0 rollback "$b0" --yes
  data "rollback to 0.11.0's backup"
  # The backup brought back n8n's env file with the old name in its comments.
  local pid
  pid="$(x systemctl show -P MainPID n8n)"
  ctl 0 install --yes
  has "install: 1 steps applied"
  has "apply n8n env file: write /etc/n8n/n8n.env: only n8c's name in its comments changes"
  [ "$(x systemctl show -P MainPID n8n)" = "$pid" ] || fail "that restarted n8n"
  ctl 0 install --yes
  has "install: 0 steps applied"
  x e2e-rename old || fail "an old name came back"
  ok "backup, restore and rollback of $b0 ($OLD) and $b2, upgrade; a second install has nothing to do"

  q 'kill "$(cat /run/e2e-ps.pid)"' || true
  wait || true
  x /usr/local/sbin/e2e-inspect secrets >"$work/secrets.out" 2>&1 || {
    cat "$work/secrets.out" >&2
    fail "secret checks"
  }
  ok "no secret in any log, journal, output or ps line"
}

# What kill-N lets n8c do last (see `e2e-rename kill`), and the timer that then runs.
KILLS=(""
  "^ln 1 n8nctl"                                             # the stamps are linked, the units written
  "^systemctl.enable.--now.n8c-backup.timer 1 n8c"           # the timers are swapped
  "^systemctl.disable.--now.n8nctl-backup.timer 1 n8c"       # the old one is off
  "^sync./etc/systemd/system$ 2 n8c"                         # the timer's step is done
  "^sync./etc/n8c. 1 n8c"                                    # the config is moved
  "^sync./var/lib/n8c. 1 n8c"                                # the state
  "^sync./var/log/n8c. 1 n8c"                                # the logs
  "^systemctl.daemon-reload 3 n8c")                          # past the rename: qdrant's unit is written

s_kill() {
  local re count timer pids before
  read -r re count timer <<<"${KILLS[$1]}"
  pids="$(x e2e-rename pids)"
  x e2e-rename kill "$re" "$count"
  ctl 137 install --yes
  phase "killed after '$(tr . ' ' <<<"${re#^}")'"
  one_timer "after the kill" "$timer-backup.timer"
  if [ "$1" = 2 ]; then
    # A power cut here: both timers are enabled, and systemd must start one of them.
    docker kill -s KILL "$c" >/dev/null
    docker start "$c" >/dev/null
    running
    ready
    pids="$(x e2e-rename pids)"
    timer="$(x e2e-rename timers | sed 's/-backup.timer//')"
    [ "$(wc -w <<<"$timer")" = 1 ] || fail "after a power cut the active timers are '$timer'"
    ok "after a power cut one timer runs: $timer"
  fi
  ctl 0 status
  before="$(newest)"
  x systemctl start "$timer-backup.service" || fail "$timer-backup.service fails"
  [ "$(newest)" != "$before" ] || fail "$timer-backup.service wrote no backup"
  ctl 0 restore "$(newest)" --dry-run
  ctl 0 install --yes
  has "all checks passed"
  [ "$(x e2e-rename pids)" = "$pids" ] || fail "a service was restarted: $pids, now $(x e2e-rename pids)"
  renamed
  data "after the rename"
  ok "status, the timer's backup and restore work; the next install ends the rename"
}

s_slots() {
  local from
  minute() { x bash -c 'echo $(($(date +%s) / 60))'; }
  past_slot() { x bash -c 'sleep $((65 - 10#$(date +%S)))'; }
  x sed -i 's/^  schedule: .*/  schedule: "*-*-* *:*:00"/; s/^  keep: .*/  keep: 3/' /etc/n8nctl/config.yaml
  binary old
  ctl 0 install --yes
  binary new
  past_slot
  from="$(minute)"
  phase "a backup every minute from now on"
  x e2e-rename kill '^ln' 1
  ctl 137 install --yes
  past_slot
  x e2e-rename kill '^systemctl enable --now n8c-backup.timer' 1
  ctl 137 install --yes
  past_slot
  # The swap close to a slot.
  x bash -c 's=$((10#$(date +%S))); [ "$s" -lt 56 ] && sleep $((56 - s)) || true'
  ctl 0 install --yes
  past_slot
  past_slot
  [ "$(x e2e-rename timers)" = n8c-backup.timer ] || fail "the new timer does not run"
  x e2e-rename slots "$from" "$(minute)" || fail "a slot was lost or started twice"
  ok "the service was started once for every slot"
}

s_refusals() {
  phase "both names at once"
  x sh -c 'mkdir /var/lib/n8c && echo x >/var/lib/n8c/something'
  local cmd
  for cmd in "install --yes" "install --dry-run" backup status; do
    # shellcheck disable=SC2086
    ctl 2 $cmd
    has "both /var/lib/n8nctl and /var/lib/n8c have something in them"
  done
  x rm -r /var/lib/n8c

  phase "a restore of $OLD that was cut off"
  binary old
  x e2e-rename kill '^systemctl daemon-reload' 1
  ctl 137 restore "$(newest)" --yes
  x test -e /etc/systemd/system/n8n.service.d/n8nctl-restore.conf || fail "$OLD left no hold"
  binary new
  ctl 1 install --dry-run
  ctl 1 install --yes
  has "has not finished"
  has "install stopped before changing anything"
  x e2e-rename new || fail "the refused install made a new name"
  ctl 1 status
  has "FAIL unfinished restore"
  has "WARN old names"
  # The lines between "to put the host back" and "then run", as the operator runs them.
  grep -qF '/var/lib/n8nctl/pending/restore' <<<"$(sed -n 's/^ERROR   //p' "$work/$scenario.$((n - 1)).out")" ||
    fail "the refusal has no lines that put the host back"
  sed -n 's/^ERROR   //p' "$work/$scenario.$((n - 1)).out" >"$work/undo.sh"
  docker cp -q "$work/undo.sh" "$c:/root/undo.sh"
  x bash -e /root/undo.sh || fail "the printed lines do not run"
  ready
  data "after the printed lines"

  phase "a hold without its record"
  q 'mkdir -p /etc/systemd/system/n8n.service.d && touch /etc/systemd/system/n8n.service.d/n8nctl-restore.conf'
  ctl 1 install --yes
  has "rm -f /etc/systemd/system/n8n.service.d/n8nctl-restore.conf && systemctl daemon-reload"
  q 'rm -r /etc/systemd/system/n8n.service.d && systemctl daemon-reload'
  ctl 0 install --yes
  renamed
  ok "each refusal changed nothing and says what to do; then install renames"
}

s_back() {
  ctl 0 install --yes
  sleep 1
  ctl 0 backup
  local mine count
  mine="$(newest)"
  count="$(backups | wc -l)"
  phase "the way back of docs/ctl/install.md"
  # The timer's service with the binary of 0.11.0, put back too early: it makes the old log folder again.
  binary old
  x systemctl start n8c-backup.service && fail "0.11.0 made a backup on the renamed host"
  binary new
  ctl 0 backup
  has "WARN both /var/log/n8nctl and /var/log/n8c have something in them"
  count=$((count + 1))
  s_way_back
  ctl 0 status
  sleep 1
  ctl 0 backup
  hasnt "pruned"
  [ "$(backups | wc -l)" = $((count + 1)) ] || fail "$OLD deleted a backup"
  x e2e-data change
  ctl 0 restore "$mine" --yes
  data "restore by $OLD of a backup of this n8c"
  ok "$OLD runs the host, keeps every backup and restores $mine"

  phase "and the rename once more"
  binary new
  ctl 0 install --yes
  renamed
  data "after the second rename"
  ok "renamed again"
}

s_back_cut() {
  local timer
  phase "a rename killed right before the timers are swapped, with a drop-in of the operator"
  q 'mkdir /etc/systemd/system/n8nctl-backup.service.d &&
    printf "[Service]\nNice=11\n" >/etc/systemd/system/n8nctl-backup.service.d/nice.conf && systemctl daemon-reload'
  x e2e-rename kill '^ln' 1
  ctl 137 install --yes
  s_way_back
  [ "$(x systemctl show -P Nice n8nctl-backup.service)" = 11 ] || fail "the drop-in is lost"
  binary new

  phase "a rename killed between the config and the state"
  x e2e-rename kill '^sync /etc/n8c ' 1
  ctl 137 install --yes
  s_way_back
  [ "$(x systemctl show -P Nice n8nctl-backup.service)" = 11 ] || fail "the drop-in is lost"
  data "after the ways back"
  ok "the lines of the guide give a half-renamed host back to $OLD"
}

# The lines of the guide, then 0.11.0's install; the host is its own again.
s_way_back() {
  docker cp -q "$work/n8c-old" "$c:/tmp/n8c-linux-$arch"
  docker cp -q "$work/way-back.sh" "$c:/root/way-back.sh"
  x bash -e /root/way-back.sh || fail "the lines of the guide do not run"
  [ "$(x n8c --version)" = "$OLD" ] || fail "n8c is $(x n8c --version)"
  x e2e-rename new || fail "a new name is left"
  ctl 0 install --yes
  has "all checks passed"
  one_timer "after the way back" n8nctl-backup.timer
  ctl 0 install --yes
  has "install: 0 steps applied"
}

s_unrenamed() {
  ctl 0 backup
  local mine count
  mine="$(newest)"
  count="$(backups | wc -l)"
  phase "$OLD put back without anything else"
  binary old
  sleep 1
  ctl 0 backup
  hasnt "pruned"
  [ "$(backups | wc -l)" = $((count + 1)) ] || fail "$OLD deleted a backup"
  x e2e-data change
  ctl 0 restore "$mine" --yes
  data "restore by $OLD"
  ok "$OLD keeps and restores $mine of this n8c"
}

# --- the host of 0.11.0 ---------------------------------------------------------------------------
if [ -z "${BASE:-}" ] || ! docker image inspect "$base" >/dev/null 2>&1; then
boot "$image" setup
binary old
[ "$(x n8c --version)" = "$OLD" ] || fail "the old binary is $(x n8c --version)"
x mkdir -p /etc/n8nctl /root/captured /root/e2e /usr/local/lib/e2e
docker cp -q test/e2e-ctl/install/inspect.sh "$c:/usr/local/sbin/e2e-inspect"
docker cp -q test/e2e-ctl/backup/data.sh "$c:/usr/local/sbin/e2e-data"
docker cp -q test/e2e-ctl/rename/host.sh "$c:/usr/local/bin/e2e-rename"
docker cp -q test/e2e-ctl/adopt/data.mjs "$c:/usr/local/lib/e2e/data.mjs"
docker cp -q "$work/markers" "$c:/root/e2e/markers"
docker cp -q "$work/config.yaml" "$c:/etc/n8nctl/config.yaml"
docker cp -q "$work/secrets.yaml" "$c:/etc/n8nctl/secrets.yaml"
q 'chmod 755 /usr/local/bin/e2e-rename; chown root:root /etc/n8nctl/* /root/e2e/markers; chmod 600 /etc/n8nctl/secrets.yaml /root/e2e/markers'
phase "n8c $OLD: install, data, backup"
ctl 0 install --yes
x e2e-data seed || fail "seeding failed"
x node /usr/local/lib/e2e/data.mjs seed || fail "seeding n8n failed"
sleep 1
ctl 0 backup
[ "$(field "$(newest)" n8nctlVersion)" = "$OLD" ] || fail "the backup is not one of $OLD"
data "$OLD"
docker stop -t 60 "$c" >/dev/null
docker commit "$c" "$base" >/dev/null
docker rm "$c" >/dev/null
fi

# --- the runs -------------------------------------------------------------------------------------
one() {
  scenario=$1
  boot "$base" "$1"
  ready
  # The daily slot may have passed in the container's clock: a backup that a boot catches up ends first.
  for _ in $(seq 1 60); do x pgrep -x n8c >/dev/null || break; sleep 1; done
  binary new
  # A kept BASE may have older ones.
  docker cp -q test/e2e-ctl/rename/host.sh "$c:/usr/local/bin/e2e-rename"
  docker cp -q test/e2e-ctl/backup/data.sh "$c:/usr/local/sbin/e2e-data"
  docker cp -q test/e2e-ctl/install/inspect.sh "$c:/usr/local/sbin/e2e-inspect"
  x chmod 755 /usr/local/bin/e2e-rename
  case "$1" in
    kill-*) s_kill "${1#kill-}" ;;
    *) "s_${1//-/_}" ;;
  esac
  phase "passed"
  docker rm -f "$c" >/dev/null
}
bad=""
declare -A pid
for s in ${ONLY:-$ALL}; do
  while [ "$(jobs -rp | wc -l)" -ge "${JOBS:-3}" ]; do sleep 1; done
  (trap - EXIT; one "$s") >"$work/$s.log" 2>&1 &
  pid[$s]=$!
done
for s in ${ONLY:-$ALL}; do
  wait "${pid[$s]}" || bad="$bad $s"
  cat "$work/$s.log"
done
scenario=all
[ -z "$bad" ] || fail "failed:$bad"
phase "e2e:ctl:rename passed on Ubuntu $ubuntu ($arch)"

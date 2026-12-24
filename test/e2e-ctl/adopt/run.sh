#!/usr/bin/env bash
# Adopt e2e of `n8c ctl`: a host where n8n was installed by hand, in a systemd Ubuntu container:
# Postgres from apt with n8n's database and another one, Node.js from NodeSource's setup script,
# real n8n from npm under a hand-written n8n.service, and beside it a real qdrant and nginx that
# are not n8c's. n8n holds real data: an owner, a workflow and a credential. `n8c ctl discover`
# reads that host, its config is completed as docs/ctl/adopt.md says, and `n8c ctl adopt` then
# runs: the dry run, refusals, a failure after the old n8n stopped, the take-over, backup and
# restore on the adopted host, also of the qdrant beside it (backup.qdrant), `adopt --undo` (also without the old settings file, on a full
# disk, one that fails, and one where neither n8n starts and the printed lines are run by hand),
# Ctrl-C and kill -9 in the middle of a run, and at last `upgrade` and `rollback`. Slow (about
# 20-30 minutes; npm installs of n8n are a good part of it). The container is removed at the end (KEEP=1 keeps it after a
# failure).
#
#   npm run e2e:ctl:adopt                 Ubuntu 24.04
#   UBUNTU=22.04 npm run e2e:ctl:adopt    Ubuntu 22.04
set -euo pipefail
cd "$(dirname "$0")/../../.."

ubuntu="${UBUNTU:-24.04}"
case "$(uname -m)" in
  arm64 | aarch64) arch=aarch64 ;;
  *) arch=x86_64 ;;
esac
# qdrant v1.18.1, as in the switch e2e.
qdrant_sum() {
  case "$1" in
    aarch64) echo 4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be ;;
    x86_64) echo 4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67 ;;
  esac
}
QDRANT_URL="https://github.com/qdrant/qdrant/releases/download/v1.18.1/qdrant-$arch-unknown-linux-musl.tar.gz"
# The n8n version of the install e2e's config.
N8N_VERSION="$(sed -n 's/^  version: //p' test/e2e-ctl/install/config.yaml | head -1)"
# The Node.js major `n8c ctl install` picks for that n8n (pickNodeMajor in
# src/ctl/modules/system.ts): n8n 2.49.9 has engines.node ">=24.0.0", and of 24, 22 and 20 the
# highest that satisfies it is 24. Change it with the version.
NODE_MAJOR=24
# What `upgrade` moves the adopted host to, the pair that the upgrade suite uses.
TO=2.50.16

image="n8c-ctl-e2e-install:$ubuntu"
tag="n8c-ctl-e2e-adopt-$$"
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
  echo "e2e:ctl:adopt FAILED: $1" >&2
  exit 1
}

# --- build ------------------------------------------------------------------------------------
phase "build the n8c server binary for $arch and the Ubuntu $ubuntu image"
bash test/e2e-ctl/build.sh "$arch" "$work/n8c"
docker build -q --build-arg "UBUNTU=$ubuntu" -t "$image" test/e2e-ctl/install >/dev/null

# Made-up secrets; none may show up in anything n8c ctl writes. The database passwords are
# letters and digits.
cat >"$work/markers" <<'EOF'
dbPassword=HandDbSECRET9k2m
otherPassword=HandOtherSECRET5x8q
ownerPassword=HandOwnerSECRET4c1a
credentialValue=HandCredSECRET7b3e
token=hand-token-SECRET-7f3a
EOF
marker() { sed -n "s/^$1=//p" "$work/markers"; }

# --- helpers ----------------------------------------------------------------------------------
x() {
  local c=$1
  shift
  docker exec "$c" "$@"
}
# sh_in SCRIPT: a shell script in the container that stops at its first failure, with root's
# usual umask: docker exec may give 0000, and a hand install has no world-writable files.
sh_in() { x "$c" bash -euo pipefail -c "umask 022; $1"; }
# A download can fail once and work a minute later.
retry() {
  local i
  for i in 1 2 3; do
    "$@" && return 0
    echo "  attempt $i failed: ${*: -1}" >&2
    sleep 30
  done
  return 1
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

# ps samples while a command runs, for the secret search: no secret on any command line.
watch_ps() { x "$c" sh -c 'echo $$ >/run/e2e-ps.pid; exec /usr/local/sbin/e2e-inspect watch-ps' & }
stop_ps() { x "$c" sh -c 'kill "$(cat /run/e2e-ps.pid)"' || true; wait || true; }

# n8n_ready: n8n on 127.0.0.1:5678 says it is ready.
n8n_ready() {
  for _ in $(seq 1 150); do
    x "$c" curl -sf --max-time 5 -o /dev/null http://127.0.0.1:5678/healthz/readiness && return 0
    sleep 2
  done
  x "$c" journalctl -u n8n -o cat --no-pager | tail -30 >&2
  fail "n8n did not become ready"
}
# The data seeded into n8n is all there. Call it after every change to the host.
data_check() { x "$c" node /usr/local/lib/e2e/data.mjs check || fail "n8n's data is not all there"; }

# --- boot -----------------------------------------------------------------------------------------
c="$tag-main"
containers="$containers $c"
phase "boot a systemd Ubuntu $ubuntu host with the n8c binary"
docker run -d --name "$c" --hostname n8c-ctl-e2e --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$image" >/dev/null
state=""
for _ in $(seq 1 60); do
  state="$(x "$c" systemctl is-system-running 2>/dev/null || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
[ "$state" = "running" ] || fail "$c: systemd did not reach running (state: '${state:-none}')"
x "$c" mkdir -p /root/captured /root/e2e /usr/local/lib/e2e
docker cp -q "$work/n8c" "$c:/usr/local/bin/n8c"
docker cp -q test/e2e-ctl/install/inspect.sh "$c:/usr/local/sbin/e2e-inspect"
docker cp -q test/e2e-ctl/adopt/host.sh "$c:/usr/local/sbin/e2e-host"
docker cp -q test/e2e-ctl/adopt/data.mjs "$c:/usr/local/lib/e2e/data.mjs"
docker cp -q "$work/markers" "$c:/root/e2e/markers"
x "$c" sh -c 'chown root:root /usr/local/bin/n8c /root/e2e/markers && chmod 755 /usr/local/bin/n8c &&
  chmod 700 /root/e2e && chmod 600 /root/e2e/markers'

# --- 1. Postgres by hand --------------------------------------------------------------------------
phase "1. Postgres from apt: n8n's role and database, and another application's"
# A server has a UTF-8 locale; without one the container's cluster would be SQL_ASCII.
sh_in 'echo LANG=C.UTF-8 >/etc/default/locale'
retry sh_in 'export DEBIAN_FRONTEND=noninteractive; apt-get -qq update
  apt-get -qq install -y postgresql >/dev/null'
# Passwords go to psql on stdin, never on a command line.
docker exec -i "$c" runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 <<EOF
CREATE ROLE n8n_user LOGIN CREATEDB PASSWORD '$(marker dbPassword)';
CREATE DATABASE n8n OWNER n8n_user;
CREATE ROLE other_app_owner LOGIN PASSWORD '$(marker otherPassword)';
CREATE DATABASE other_app OWNER other_app_owner;
\\connect other_app
SET ROLE other_app_owner;
CREATE TABLE keep (id int PRIMARY KEY, note text);
INSERT INTO keep VALUES (1, 'other application, do not touch');
EOF

# --- 2. Node.js and n8n by hand -------------------------------------------------------------------
phase "2. Node.js $NODE_MAJOR from NodeSource's setup script"
# Into a log: the script and apt warn a lot on the way.
retry sh_in "export DEBIAN_FRONTEND=noninteractive
  exec >/root/e2e/nodejs.log 2>&1
  curl -fsSL https://deb.nodesource.com/setup_$NODE_MAJOR.x -o /root/e2e/nodesource-setup.sh
  bash /root/e2e/nodesource-setup.sh
  apt-get -qq install -y nodejs" || {
  x "$c" tail -30 /root/e2e/nodejs.log >&2
  fail "Node.js from NodeSource"
}
x "$c" node --version
phase "2. npm install -g n8n@$N8N_VERSION (several minutes)"
retry sh_in "HOME=/root npm install -g n8n@$N8N_VERSION >/root/e2e/npm.log 2>&1" || {
  x "$c" tail -30 /root/e2e/npm.log >&2
  fail "npm install of n8n"
}
npm_prefix="$(x "$c" sh -c 'HOME=/root npm prefix -g')"
n8n_bin="$(x "$c" sh -c 'command -v n8n')"
echo "  npm put n8n in: prefix $npm_prefix, command $n8n_bin -> $(x "$c" readlink -f "$n8n_bin")"
[ "$n8n_bin" = /usr/bin/n8n ] || fail "n8n is $n8n_bin, the unit below runs /usr/bin/n8n"

# --- 3. the service by hand -----------------------------------------------------------------------
phase "3. the user n8n, /etc/default/n8n and a hand-written n8n.service"
sh_in 'useradd -m n8n'
# No encryption key: n8n writes its own into /home/n8n/.n8n/config at its first start.
# N8N_LISTEN_ADDRESS: n8n's default is ::, and the container has no IPv6.
cat >"$work/n8n.default" <<EOF
DB_TYPE=postgresdb
DB_POSTGRESDB_HOST=localhost
DB_POSTGRESDB_DATABASE=n8n
DB_POSTGRESDB_USER=n8n_user
DB_POSTGRESDB_PASSWORD=$(marker dbPassword)
N8N_PORT=5678
N8N_LISTEN_ADDRESS=127.0.0.1
N8N_HOST=n8n.example.test
N8N_PROTOCOL=https
WEBHOOK_URL=https://n8n.example.test/
EXECUTIONS_DATA_PRUNE=true
N8N_PAYLOAD_SIZE_MAX=32
N8N_RUNNERS_AUTH_TOKEN=$(marker token)
EOF
# One setting is in the unit itself, so both places have to be read.
cat >"$work/n8n.service" <<'EOF'
[Unit]
Description=n8n
After=network.target postgresql.service

[Service]
Type=simple
User=n8n
Environment=GENERIC_TIMEZONE=Europe/Berlin
EnvironmentFile=/etc/default/n8n
ExecStart=/usr/bin/n8n start
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
docker cp -q "$work/n8n.default" "$c:/etc/default/n8n"
docker cp -q "$work/n8n.service" "$c:/etc/systemd/system/n8n.service"
sh_in 'chown root:root /etc/default/n8n /etc/systemd/system/n8n.service
  chmod 600 /etc/default/n8n; chmod 644 /etc/systemd/system/n8n.service
  systemctl daemon-reload; systemctl enable --quiet --now n8n'
n8n_ready
x "$c" test -f /home/n8n/.n8n/config || fail "n8n wrote no /home/n8n/.n8n/config"

# --- 4. services that must stay untouched ---------------------------------------------------------
phase "4. qdrant from its release, as vector-db.service on 6333 and 6334, with one point"
sh_in "mkdir -p /opt/vector-db /etc/vector-db /srv/vector-db"
retry x "$c" curl -fsSL -o /root/e2e/qdrant.tar.gz "$QDRANT_URL"
sh_in "echo '$(qdrant_sum "$arch")  /root/e2e/qdrant.tar.gz' | sha256sum -c --quiet
  tar -xzf /root/e2e/qdrant.tar.gz -C /opt/vector-db qdrant
  chown root:root /opt/vector-db/qdrant"
cat >"$work/vector-db.yaml" <<'EOF'
# qdrant, set up by hand
service:
  host: 127.0.0.1
  http_port: 6333
  grpc_port: 6334
telemetry_disabled: true
EOF
cat >"$work/vector-db.service" <<'EOF'
[Unit]
Description=Vector database
After=network.target

[Service]
WorkingDirectory=/srv/vector-db
ExecStart=/opt/vector-db/qdrant --config-path /etc/vector-db/config.yaml
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
docker cp -q "$work/vector-db.yaml" "$c:/etc/vector-db/config.yaml"
docker cp -q "$work/vector-db.service" "$c:/etc/systemd/system/vector-db.service"
sh_in 'chown root:root /etc/vector-db/config.yaml /etc/systemd/system/vector-db.service
  chmod 644 /etc/vector-db/config.yaml /etc/systemd/system/vector-db.service
  systemctl daemon-reload; systemctl enable --quiet --now vector-db
  for _ in $(seq 1 60); do curl -sf -o /dev/null http://127.0.0.1:6333/collections && break; sleep 1; done
  q() { curl -sSf --max-time 20 -o /dev/null -H "content-type: application/json" -X PUT \
    "http://127.0.0.1:6333$1" -d "$2"; }
  q /collections/hand "{\"vectors\":{\"size\":4,\"distance\":\"Dot\"}}"
  q "/collections/hand/points?wait=true" \
    "{\"points\":[{\"id\":1,\"vector\":[0.5,0.25,0.125,1],\"payload\":{\"k\":\"by hand\"}}]}"'

phase "4. nginx from apt with a server block of its own that proxies to n8n"
# Without IPv6 the distro's default site cannot listen, and apt's start of nginx fails.
retry sh_in 'export DEBIAN_FRONTEND=noninteractive
  apt-get -qq install -y nginx >/dev/null 2>&1 || { [ ! -e /proc/net/if_inet6 ] &&
    rm -f /etc/nginx/sites-enabled/default && apt-get -qq install -y nginx >/dev/null; }'
cat >"$work/nginx-n8n.conf" <<'EOF'
server {
    listen 80;
    server_name n8n.example.test;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name n8n.example.test;
    ssl_certificate /etc/ssl/certs/n8n-e2e.crt;
    ssl_certificate_key /etc/ssl/private/n8n-e2e.key;
    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:5678;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF
docker cp -q "$work/nginx-n8n.conf" "$c:/etc/nginx/conf.d/n8n.conf"
sh_in 'chown root:root /etc/nginx/conf.d/n8n.conf
  nginx -t 2>/dev/null; systemctl enable --quiet nginx; systemctl reload-or-restart nginx'

# --- 5. real data in n8n --------------------------------------------------------------------------
phase "5. real data in n8n: owner, API key, credential, workflow"
x "$c" node /usr/local/lib/e2e/data.mjs seed || fail "seeding n8n failed"
data_check
# What "untouched" means from here on: Part B compares against this file.
x "$c" sh -c 'e2e-host untouched >/root/e2e/untouched.before'
for want in "unit vector-db enabled active" "unit nginx enabled active" \
  "unit postgresql@16-main" '"payload":{"k":"by hand"}' "nginx healthz 200" \
  "database other_app|other_app_owner|" "rows 1|other application, do not touch"; do
  # Ubuntu 22.04 has Postgres 14 under another unit name.
  [ "$ubuntu" = 24.04 ] || [ "$want" != "unit postgresql@16-main" ] || continue
  x "$c" grep -qF -- "$want" /root/e2e/untouched.before || {
    x "$c" cat /root/e2e/untouched.before >&2
    fail "the hand host lacks: $want"
  }
done

# --- 6. discover ----------------------------------------------------------------------------------
phase "6. n8c ctl discover on the hand-installed host"
snapshot() {
  x "$c" e2e-inspect snapshot
  x "$c" e2e-host n8n
  x "$c" e2e-host untouched
}
before="$(snapshot)"
watch_ps
ctl discover discover --output /root/discovered.yaml
stop_ps
echo "$out"
expect_code "n8c ctl discover" 0
has "n8c ctl discover" "wrote /root/discovered.yaml: "
[ "$(snapshot)" = "$before" ] || fail "discover changed the host"
x "$c" cp /root/discovered.yaml /root/captured/discovered.yaml
template="$(x "$c" cat /root/discovered.yaml)"
printf '%s\n' "$template"
# block NAME: the lines of the top-level block NAME of the template.
block() { awk -v name="$1:" '$0 == name { on = 1; next } /^[^ #]/ { on = 0 } on' <<<"$template"; }
# value BLOCK LINE: that block has exactly this line.
value() { block "$1" | grep -qxF -- "  $2" || fail "discover: $1 lacks '$2'"; }
value n8n "version: $N8N_VERSION"
value n8n "port: 5678"
value postgres "database: n8n"
value postgres "user: n8n_user"
echo "  ok   discover found n8n $N8N_VERSION on port 5678, database n8n, user n8n_user"
# The qdrant is not n8c's: its data is offered for the backups, and the qdrant block is a comment. Its
# config names no folders, so they are ./storage and ./snapshots below the unit's WorkingDirectory=.
grep -q '^qdrant:' <<<"$template" && fail "discover wrote a qdrant block for a qdrant that is not n8c's"
grep -qx '# qdrant:' <<<"$template" || fail "the qdrant block is not there as a comment"
[ "$(block backup | sed -n '/^  qdrant:$/,$p' | grep -v '^ *#')" = "  qdrant:
    unit: vector-db.service
    httpPort: 6333
    storagePath: /srv/vector-db/storage
    snapshotsPath: /srv/vector-db/snapshots" ] || fail "discover: another backup.qdrant than the host has"
tr -s '# \n' ' ' <<<"$template" | grep -qE 'would (stop|refuse)|could not check' &&
  fail "discover doubts a qdrant that backup and restore take"
echo "  ok   discover offers vector-db.service as backup.qdrant, with the folders it uses"
grep -qE "^# - n8n $N8N_VERSION runs as the systemd unit n8n\\.service \\(pid [0-9]+\\)\\.\$" \
  <<<"$template" || fail "the template does not name n8n's unit"

data_check

# --- 7. the config, completed ---------------------------------------------------------------------
phase "7. the config without the nginx block and backup.qdrant; the secret setting into secrets.yaml"
# Without them n8c leaves the qdrant and the nginx of this host alone. backup.qdrant has a phase of its
# own (12c), with the block that discover wrote.
# discover leaves schedule and keep commented out; the phases below need the timer and pruning.
sh_in "install -d -m 700 /etc/n8nctl
  awk '/^(nginx|  qdrant):/ { skip = 1; next } /^[^ #]/ { skip = 0 } !skip' /root/discovered.yaml |
    sed 's/^  # \(schedule\|keep\): /  \1: /' >/etc/n8nctl/config.yaml
  printf \"n8nEnv:\\n  N8N_RUNNERS_AUTH_TOKEN: '%s'\\n\" \"\$(sed -n 's/^token=//p' /root/e2e/markers)\" \
    >/etc/n8nctl/secrets.yaml
  chmod 600 /etc/n8nctl/config.yaml /etc/n8nctl/secrets.yaml"
x "$c" grep -qE '^( *qdrant|nginx):|^[^#]*FILL IN"$' /etc/n8nctl/config.yaml &&
  fail "the completed config still has a qdrant or nginx block, or a FILL IN"
[ "$(x "$c" grep -cE '^  (schedule|keep): ' /etc/n8nctl/config.yaml)" = 2 ] ||
  fail "the completed config lacks the schedule or keep"

# --- helpers for adopt ----------------------------------------------------------------------------
old_unit="$(x "$c" sha256sum /etc/systemd/system/n8n.service)"
# q SCRIPT: its output; for tests of one thing on the host.
q() { x "$c" sh -c "$1"; }
pg_pid() { q 'systemctl show -P MainPID postgresql@16-main'; }
# proc_env VAR=VALUE: the running n8n has that variable in its environment.
proc_env() { q "tr '\\0' '\\n' </proc/\$(systemctl show -P MainPID n8n)/environ | grep -qxF -- \"$1\""; }
untouched() {
  sh_in 'e2e-host untouched | diff /root/e2e/untouched.before - >&2' ||
    fail "$1 touched what it must leave alone"
}
lacks() { ! grep -qF -- "$2" <<<"$out" || {
  echo "$out" >&2
  fail "$1: output has '$2'"
}; }
show_run() { grep -E '^(ERROR|WARN|FAIL|goes|run |apply |not done|adopt|SIG|safety|no longer|kept|to go|next)' <<<"$out" | cut -c1-200 || true; }
# As untouched, for a host where n8n is down: nginx's answer is n8n's then.
untouched_without_n8n() {
  sh_in 'e2e-host untouched | grep -v "^nginx healthz" |
    diff <(grep -v "^nginx healthz" /root/e2e/untouched.before) - >&2' ||
    fail "$1 touched what it must leave alone"
}
# No file of adopt's is left beside a unit, and no mark of an unfinished run or restart. Not counted: the
# temporary file of a write (NAME.tmp-ID) that a kill -9 in that very instant leaves, which nothing reads.
no_leftovers() {
  local left
  left="$(q 'ls -d /etc/systemd/system/*.n8c-adopt-* /var/lib/n8nctl/pending/* 2>/dev/null |
    grep -v "\.tmp-[0-9a-f-]*\$" | tr "\n" " " || true')"
  [ -z "$left" ] || fail "$1 left a file of an unfinished run: $left"
}

# n8n runs from ctl's unit with its data.
adopted() {
  n8n_ready
  data_check
  [ "$(q 'echo "$(systemctl show -P User n8n) $(systemctl is-active n8n) $(systemctl is-enabled n8n)"')" = "n8n active enabled" ] ||
    fail "$1: n8n.service is not running as n8n, enabled"
  [ "$(x "$c" sha256sum /etc/systemd/system/n8n.service)" != "$old_unit" ] || fail "$1: the unit is still the old one"
  [ "$(q 'getent passwd n8n | cut -d: -f6')" = /var/lib/n8n ] || fail "$1: the home of the user n8n is not /var/lib/n8n"
  proc_env N8N_USER_FOLDER=/var/lib/n8n || fail "$1: n8n does not run on ctl's folder"
  untouched "$1"
}
# The old n8n runs again as before, with its data.
old_back() {
  # undo returns when the port listens; n8n answers its API a moment later.
  n8n_ready
  data_check
  [ "$(x "$c" sha256sum /etc/systemd/system/n8n.service)" = "$old_unit" ] || fail "$1: the old unit is not back"
  [ "$(q 'getent passwd n8n | cut -d: -f6')" = /home/n8n ] || fail "$1: the home of the user n8n is not back"
  [ "$(q 'echo "$(systemctl is-active n8n) $(systemctl is-enabled n8n)"')" = "active enabled" ] ||
    fail "$1: the old n8n is not running, enabled"
  x "$c" systemctl is-active --quiet n8nctl-backup.timer && fail "$1: the backup timer still runs"
  proc_env HOME=/home/n8n || fail "$1: the old n8n does not run with its old home"
  proc_env N8N_USER_FOLDER=/var/lib/n8n && fail "$1: the old n8n runs on ctl's folder"
  no_leftovers "$1"
  untouched "$1"
}
# undo LABEL: adopt --undo succeeds and the old n8n is back.
undo() {
  ctl "$1" adopt --undo --yes
  show_run
  expect_code "$1" 0
  has "$1" "adopt undone: the old n8n runs again from n8n.service"
  old_back "$1"
}
# adopt_ok LABEL: adopt succeeds and n8n runs from ctl's unit.
adopt_ok() {
  ctl "$1" adopt --yes
  show_run
  expect_code "$1" 0
  has "$1" "adopt complete: n8n $N8N_VERSION runs from n8c ctl's n8n.service, on the same database"
  adopted "$1"
}
# signalled LABEL SIGNAL PATTERN [OPTION]: `adopt [OPTION] --yes`, sent SIGNAL once a line of its
# output matches PATTERN; waits for it and for the copy it may have started. Output and exit code as with `run`.
signalled() {
  # set -m: a shell without it makes a job in the background ignore Ctrl-C.
  set +e
  docker exec "$c" bash -c 'set -m
    n8c ctl adopt "${@:4}" --yes </dev/null >"$1" 2>&1 & pid=$!
    for _ in $(seq 6000); do
      grep -q -- "$3" "$1" && break
      kill -0 $pid 2>/dev/null || break
      sleep 0.05
    done
    kill -"$2" $pid
    wait $pid; code=$?
    while pgrep -x "cp|npm|pg_dump" >/dev/null; do sleep 0.5; done
    exit $code' _ "/root/captured/$1.out" "$2" "$3" "${@:4}" 2>/dev/null
  code=$?
  set -e
  out="$(x "$c" cat "/root/captured/$1.out")"
  show_run
}

# --- 8. dry run ------------------------------------------------------------------------------------
# nothing_of_ctl WHAT: the host is as it was and n8c ctl has put nothing on it.
nothing_of_ctl() {
  [ "$(snapshot)" = "$before" ] || fail "$1 changed the host"
  q '[ -z "$(ls -d /var/lib/n8n /var/lib/n8nctl/state.json /var/backups/n8n 2>/dev/null)" ]' ||
    fail "$1 left something of n8c ctl's"
}
phase "8. adopt --dry-run: the plan"
q 'dpkg -s postgresql-contrib >/dev/null 2>&1' && fail "the hand host has postgresql-contrib already"
before="$(snapshot)"
# Sampled from here to the end.
watch_ps
ctl dry-run adopt --dry-run
echo "$out"
expect_code "adopt --dry-run" 0
for line in "preflight passed" \
  "found n8n $N8N_VERSION, run by the systemd unit n8n.service as the user n8n, from /usr/lib/node_modules/n8n" \
  "found n8n's files in /home/n8n/.n8n (" \
  "found the database n8n (" \
  "and its role n8n_user in the Postgres on this host" \
  "Postgres: apt adds the package postgresql-contrib and changes no other, while the old n8n still runs" \
  "the home of the user n8n becomes /var/lib/n8n" \
  "database role n8n_user: loses no rights" \
  "memory limits: none now -> high 4G, max 5G" \
  '  N8N_USER_FOLDER: "/home/n8n" -> "/var/lib/n8n"' \
  '  N8N_EDITOR_BASE_URL: not set -> "https://n8n.example.test/"' \
  "settings carried by the config and the secrets file: EXECUTIONS_DATA_PRUNE, GENERIC_TIMEZONE, N8N_PAYLOAD_SIZE_MAX, N8N_RUNNERS_AUTH_TOKEN" \
  "settings that n8n has now and loses: none" \
  "left as they are: /home/n8n/.n8n, the unit file (in the safety copy), /etc/default/n8n, every other database and program on this host" \
  ": db.dump, the unit's files, /etc/default/n8n" \
  "dry run: nothing changed"; do
  has "adopt --dry-run" "$line"
done
q '! ls -d /etc/n8n 2>/dev/null' || fail "the dry run made /etc/n8n"
nothing_of_ctl "the dry run"

# --- 9. refusals -----------------------------------------------------------------------------------
phase "9. refusals on the hand host: each exit 1, nothing changed"
# refused LABEL MESSAGE [OPTIONS...]: a real adopt, not a dry run, says MESSAGE and does nothing.
refused() {
  local label=$1 message=$2
  shift 2
  before="$(snapshot)"
  ctl "$label" adopt --yes "$@"
  grep '^ERROR' <<<"$out" | cut -c1-160 || true
  expect_code "$label" 1
  has "$label" "$message"
  has "$label" "ERROR adopt stopped before changing anything"
  nothing_of_ctl "$label"
}
# variant NAME SED-SCRIPT: the config with one change, as /root/e2e/NAME.yaml.
variant() { x "$c" sh -c 'sed "$2" /etc/n8nctl/config.yaml >"/root/e2e/$1.yaml"' _ "$1" "$2"; }
variant version "s/version: $N8N_VERSION/version: 2.49.8/"
refused other-version "n8n $N8N_VERSION runs here, and n8n.version in the config is 2.49.8" --config /root/e2e/version.yaml
variant user 's/user: n8n_user/user: someone_else/'
refused other-user "n8n's database user is n8n_user, and postgres.user in the config is someone_else" --config /root/e2e/user.yaml
# The two edits that the comment names. With the block adopt takes a qdrant over
# (test/e2e-ctl/adopt-qdrant), but only on the port it has.
sh_in "awk '/^nginx:/ { skip = 1; next } /^[^ #]/ { skip = 0 } !skip' /root/discovered.yaml |
  sed -e '/^# qdrant:\$/,/^\$/s/^# //' -e '/^  qdrant:\$/,\$d' -e 's/httpPort: 6333/httpPort: 6335/' >/root/e2e/qdrant.yaml"
refused qdrant-block "qdrant listens on port 6333, 6334, and qdrant.httpPort in the config is 6335" --config /root/e2e/qdrant.yaml
variant path 's#^  env:$#  env:\n    N8N_BINARY_DATA_STORAGE_PATH: /home/n8n/.n8n/storage#'
refused path-setting "N8N_BINARY_DATA_STORAGE_PATH in n8n.env of the config or n8nEnv of /etc/n8nctl/secrets.yaml points into n8n's old folder" \
  --config /root/e2e/path.yaml
sh_in 'mkdir /etc/n8n; echo "SOMEBODY=else" >/etc/n8n/n8n.env'
refused env-in-the-way "/etc/n8n/n8n.env exists, which is where n8c ctl writes n8n's settings"
sh_in 'rm /etc/n8n/n8n.env; rmdir /etc/n8n'
sh_in 'printf "[Timer]\nOnCalendar=2099-01-01\nUnit=n8n.service\n[Install]\nWantedBy=timers.target\n" \
    >/etc/systemd/system/e2e-kick.timer
  systemctl daemon-reload; systemctl enable --quiet --now e2e-kick.timer'
refused timer "e2e-kick.timer would start n8n.service again after adopt disabled it"
sh_in 'systemctl disable --quiet --now e2e-kick.timer; rm /etc/systemd/system/e2e-kick.timer; systemctl daemon-reload'
# As with a Node.js that only n8n's user has: none in root's PATH, and NodeSource's source there.
sh_in 'mv /usr/bin/node /usr/bin/node.aside'
refused second-nodesource "/etc/apt/sources.list.d/nodesource.sources already has apt get Node.js from deb.nodesource.com"
sh_in 'mv /usr/bin/node.aside /usr/bin/node'
sh_in 'cp -a /etc/systemd/system/n8n.service /root/e2e/unit.orig
  sed -i "s/^\[Service\]$/[Service]\nTimeoutStopSec=infinity/" /etc/systemd/system/n8n.service
  systemctl daemon-reload'
before="$(snapshot)"
ctl stop-for-ever adopt --dry-run
expect_code "a unit that may take for ever to stop" 1
has "a unit that may take for ever to stop" "n8n.service may take for ever to stop: its TimeoutStopSec= is infinity"
nothing_of_ctl "the dry run over TimeoutStopSec=infinity"
sh_in 'cp -a /root/e2e/unit.orig /etc/systemd/system/n8n.service; systemctl daemon-reload'
[ "$(x "$c" sha256sum /etc/systemd/system/n8n.service)" = "$old_unit" ] || fail "the unit is not as it was"
# Without the secrets file's setting the plan names it as lost, without its value (the secret
# search at the end reads this output).
sh_in 'mv /etc/n8nctl/secrets.yaml /root/e2e/secrets.yaml'
ctl lost-setting adopt --dry-run
expect_code "dry run without the secrets file" 0
has "dry run without the secrets file" "settings that n8n has now and loses: N8N_RUNNERS_AUTH_TOKEN"
sh_in 'mv /root/e2e/secrets.yaml /etc/n8nctl/secrets.yaml'
data_check

# --- 10. a failure after the old n8n was stopped ---------------------------------------------------
phase "10. a setting that keeps n8n from starting: adopt puts the old n8n back"
pg="$(pg_pid)"
[ "${pg:-0}" -gt 0 ] || fail "could not read Postgres's process id"
variant broken 's/^  env:$/  env:\n    NODE_OPTIONS: "--no-such-flag"/'
ctl broken adopt --yes --config /root/e2e/broken.yaml
show_run
expect_code "adopt with a setting that breaks n8n" 1
has "failed adopt" 'ERROR adopt failed at "install: every step that is not done yet": n8n readiness: '
has "failed adopt" "the old n8n runs again from n8n.service"
has "failed adopt" "the Ubuntu package postgresql-contrib, which adopt added: apt-get remove postgresql-contrib"
has "failed adopt" "fix what failed, then run adopt again"
[ "$(grep -c '^ERROR' <<<"$out")" = 1 ] || fail "only what failed should print as ERROR"
old_back "the failed adopt"
q 'dpkg -s postgresql-contrib >/dev/null 2>&1' || fail "postgresql-contrib is not there"
[ "$(pg_pid)" = "$pg" ] || fail "Postgres was restarted"
# The copy that the failed run made is set aside, and the old n8n goes on writing to its own folder:
# the next adopt must copy that folder again.
has "failed adopt" "n8n's files from a take-over that was taken back ("
q 'test ! -e /var/lib/n8n/.n8n' || fail "the copy of the failed run is still in ctl's place"
[ "$(q 'ls /var/lib/n8n-before-adopt | wc -l')" = 1 ] || fail "the copy of the failed run is not set aside"
q 'test -f /var/lib/n8n-before-adopt/*/config' || fail "what is set aside is not n8n's folder"
q 'runuser -u n8n -- sh -c "echo after-the-failed-run >/home/n8n/.n8n/e2e-after-failed-run"' ||
  fail "could not write as n8n"

# --- 11. the adoption ------------------------------------------------------------------------------
phase "11. adopt --yes"
adopt_ok adopt
for line in "safety copy: /var/backups/n8n/adopt-" \
  "(n8c never deletes it; it holds a dump of the database and the old n8n's settings files)" \
  "/etc/default/n8n (it still holds the old n8n's settings, maybe its database password and key)" \
  "the old folder /home/n8n/.n8n" \
  "kept from an earlier take-over that was undone, and in no backup: /var/lib/n8n-before-adopt/" \
  "to go back to the old n8n: sudo n8c ctl adopt --undo" \
  "next: sudo n8c ctl backup, then sudo n8c ctl status"; do
  has "adopt" "$line"
done
lacks "adopt" "apt adds the package"
[ "$(q 'cat /var/lib/n8n/.n8n/e2e-after-failed-run')" = after-the-failed-run ] ||
  fail "what the old n8n wrote after the failed run did not come along"
[ "$(q 'ls /var/lib/n8n-before-adopt | wc -l')" = 1 ] || fail "the failed run's copy is not the one set aside"
q 'test ! -e /var/lib/n8n-before-adopt/*/e2e-after-failed-run' || fail "the copy set aside is in use"
[ "$(pg_pid)" = "$pg" ] || fail "Postgres was restarted"
for var in HOME=/var/lib/n8n GENERIC_TIMEZONE=Europe/Berlin EXECUTIONS_DATA_PRUNE=true \
  N8N_PAYLOAD_SIZE_MAX=32; do
  proc_env "$var" || fail "the new n8n lacks $var"
done
# The secret one is compared inside the container, so its value is on no command line.
sh_in 'tr "\0" "\n" </proc/$(systemctl show -P MainPID n8n)/environ |
  grep -qxFf <(sed -n "s/^token=/N8N_RUNNERS_AUTH_TOKEN=/p" /root/e2e/markers)' ||
  fail "the new n8n lacks N8N_RUNNERS_AUTH_TOKEN"
q 'test -f /home/n8n/.n8n/config && test -f /var/lib/n8n/.n8n/config' ||
  fail "the old folder or the new one is missing"
# The safety copy of this run and the one of the failed run: root's alone.
sh_in 'for copy in /var/backups/n8n/adopt-*; do
    [ "$(stat -c "%U:%G %a" "$copy")" = "root:root 700" ]
    [ -s "$copy/db.dump" ]
    cmp -s "$copy/env/etc/default/n8n" /etc/default/n8n
    [ -z "$(find "$copy" -type f ! -perm 600 -o -type f ! -user root)" ]
  done' || fail "a safety copy is not there with db.dump and the settings file, root's alone"
[ "$(q 'stat -c "%U %a" /var/lib/n8n-before-adopt')" = "root 700" ] ||
  fail "/var/lib/n8n-before-adopt is not root's alone"
q 'apt-get -qq update >/root/e2e/apt-update.log 2>&1' || fail "apt-get update fails after adopt"
echo "  ok   n8n runs from ctl's unit with the carried settings; safety copies; apt works; the rest untouched"

# --- 12. a managed host ----------------------------------------------------------------------------
phase "12. the adopted host: status, install --dry-run, backup, restore, keep, a second adopt"
# No backup exists yet, which a plain status counts as a failure; nothing else may.
ctl status status
grep -v '^OK' <<<"$out" || true
expect_code "status before the first backup" 1
[ "$(grep -c '^FAIL' <<<"$out")" = 1 ] && grep -qE '^FAIL newest backup +no backups$' <<<"$out" ||
  fail "status should fail on the missing backup only"
ctl install-dry install --dry-run
expect_code "install --dry-run" 0
has "install --dry-run" "dry run: 0 steps would run, "
copies="$(q 'ls -d /var/backups/n8n/adopt-*')"
# newest_backup: the name of the newest backup folder.
newest_backup() { q 'ls /var/backups/n8n | grep "^2" | tail -1'; }
ctl backup backup
expect_code "backup" 0
has "backup" "backup complete: "
b="$(newest_backup)"
q "grep -qF '\"qdrantVersion\": \"none\"' /var/backups/n8n/$b/manifest.json" || fail "the backup names a qdrant"
q "! ls -d /var/backups/n8n/$b/*qdrant* 2>/dev/null" || fail "the backup holds a qdrant snapshot"
# no_old_copies NAME: that backup holds none of the copies kept aside.
no_old_copies() {
  q "tar -tzf /var/backups/n8n/$1/var-lib-n8n.tar.gz >/root/e2e/tar.list && grep -q '\\.n8n/config' /root/e2e/tar.list &&
    ! grep -q before-adopt /root/e2e/tar.list" || fail "backup $1 holds a copy kept aside, or no n8n files"
}
no_old_copies "$b"
ctl status-backup status
expect_code "status after the backup" 0
ctl restore restore "$b" --yes
grep -E '^(run|ERROR|restore|FAIL|all checks)' <<<"$out" | cut -c1-160
expect_code "restore" 0
has "restore" "restore complete from $b"
adopted "restore"
sleep 1
variant keep1 's/keep: 7/keep: 1/'
ctl backup-keep1 backup --config /root/e2e/keep1.yaml
expect_code "backup with keep 1" 0
has "backup with keep 1" "pruned $b"
[ "$(q 'ls -d /var/backups/n8n/adopt-*')" = "$copies" ] || fail "backup's pruning took a safety copy"
ctl again adopt --yes
expect_code "a second adopt" 0
has "a second adopt" "nothing to adopt: this host is already managed by n8c ctl"

# --- 12b. a full disk -------------------------------------------------------------------------------
phase "12b. no room at n8c ctl's state: adopt --undo refuses and n8c ctl's n8n runs on"
# The folder of the state file and of the marks, on a file system of its own that is then filled.
sh_in 'cp -a /var/lib/n8nctl /root/e2e/n8nctl.aside
  mount -t tmpfs -o size=256k,mode=$(stat -c %a /var/lib/n8nctl) tmpfs /var/lib/n8nctl
  cp -a /root/e2e/n8nctl.aside/. /var/lib/n8nctl/
  dd if=/dev/zero of=/var/lib/n8nctl/e2e-fill bs=4k 2>/dev/null || true
  [ "$(df --output=avail /var/lib/n8nctl | tail -1)" -eq 0 ]'
pid="$(q 'systemctl show -P MainPID n8n')"
ctl full-disk adopt --undo --yes
show_run
grep -v '^run ' <<<"$out" | tail -5
expect_code "adopt --undo on a full disk" 1
has "adopt --undo on a full disk" "the undo could not be recorded in "
lacks "adopt --undo on a full disk" "run   stop and disable"
[ "$(q 'systemctl show -P MainPID n8n')" = "$pid" ] || fail "n8n was stopped on a full disk"
sh_in 'rm /var/lib/n8nctl/e2e-fill
  cmp /var/lib/n8nctl/state.json /root/e2e/n8nctl.aside/state.json
  umount /var/lib/n8nctl
  rm -r /root/e2e/n8nctl.aside'
adopted "adopt --undo on a full disk"
no_leftovers "adopt --undo on a full disk"

# --- 12c. backup.qdrant ------------------------------------------------------------------------------
phase "12c. backup.qdrant: vector-db.service into a backup, and its data back from it"
# The block that discover wrote (phase 6), put at the end of the adopted host's config.
sh_in "{ cat /etc/n8nctl/config.yaml; sed -n '/^  qdrant:\$/,\$p' /root/discovered.yaml; } >/root/e2e/hand-qdrant.yaml
  sed 's#^    snapshotsPath: .*#    snapshotsPath: /srv/vector-db#' /root/e2e/hand-qdrant.yaml \
    >/root/e2e/hand-qdrant-wrong.yaml"
points() {
  q 'curl -sSf --max-time 20 -H "content-type: application/json" -d "{\"exact\":true}" \
    http://127.0.0.1:6333/collections/hand/points/count | sed -n "s/.*\"count\":\([0-9]*\).*/\1/p"'
}
# What a restore of its data must leave as it is: the unit file, the binary and the config. Its start
# time is the one line of `untouched` that a restore changes.
hand_files() { sh_in 'e2e-host untouched | grep -v "^start vector-db "'; }
hand_before="$(hand_files)"
hand_pid="$(q 'systemctl show -P MainPID vector-db')"
[ "$(points)" = 1 ] || fail "the hand qdrant does not hold one point"
sleep 1
ctl hand-qdrant-wrong backup --config /root/e2e/hand-qdrant-wrong.yaml
grep '^ERROR' <<<"$out" | cut -c1-200 || true
expect_code "backup with a wrong snapshotsPath" 1
has "backup with a wrong snapshotsPath" "but it is not in /srv/vector-db; set backup.qdrant.snapshotsPath"
q '! ls /srv/vector-db/snapshots | grep -q "^full-snapshot.*snapshot\$"' ||
  fail "the snapshot was not deleted through the API"
sleep 1
ctl hand-qdrant-backup backup --config /root/e2e/hand-qdrant.yaml
expect_code "backup with backup.qdrant" 0
lacks "backup with backup.qdrant" "restore would refuse"
b="$(newest_backup)"
q "test -s /var/backups/n8n/$b/qdrant.snapshot &&
  grep -qF '\"qdrantVersion\": \"1.18.1\"' /var/backups/n8n/$b/manifest.json" ||
  fail "the backup holds no snapshot of qdrant 1.18.1"
q '! ls /srv/vector-db/snapshots | grep -q "^full-snapshot"' || fail "the backup left its snapshot with qdrant"
[ "$(q 'systemctl show -P MainPID vector-db')" = "$hand_pid" ] || fail "the backup restarted qdrant"
[ "$(hand_files)" = "$hand_before" ] || fail "the backup changed the hand qdrant"
q 'curl -sSf --max-time 20 -o /dev/null -H "content-type: application/json" -X PUT \
  "http://127.0.0.1:6333/collections/hand/points?wait=true" \
  -d "{\"points\":[{\"id\":2,\"vector\":[1,1,1,1],\"payload\":{\"k\":\"later\"}}]}"' ||
  fail "adding a second point"
[ "$(points)" = 2 ] || fail "the hand qdrant does not hold two points"
# A unit that restore would refuse: the backup says so. A drop-in, so the unit file stays as it is.
sh_in "mkdir /etc/systemd/system/vector-db.service.d
  printf '[Service]\nEnvironment=E2E=1\n' >/etc/systemd/system/vector-db.service.d/e2e.conf; systemctl daemon-reload"
ctl hand-qdrant-warn backup --config /root/e2e/hand-qdrant.yaml --dry-run
expect_code "backup of a unit that cannot be restored" 0
has "backup of a unit that cannot be restored" \
  "WARN the backup can be taken, but restore would refuse this qdrant: vector-db.service cannot be restored: it sets Environment="
sh_in 'rm -r /etc/systemd/system/vector-db.service.d; systemctl daemon-reload'
owner="$(q 'stat -c "%U:%G %a" /srv/vector-db/storage')"
ctl hand-qdrant-dry restore "$b" --config /root/e2e/hand-qdrant.yaml --dry-run
expect_code "restore --dry-run with backup.qdrant" 0
[ "$(points)" = 2 ] || fail "the dry run changed the hand qdrant"
ctl hand-qdrant-restore restore "$b" --config /root/e2e/hand-qdrant.yaml --yes
grep -E '^(run|ERROR|restore|kept|FAIL|OK .*(vector-db|qdrant)|all checks)' <<<"$out" | cut -c1-160 || true
expect_code "restore with backup.qdrant" 0
has "restore with backup.qdrant" "run   qdrant (vector-db.service): load qdrant.snapshot"
grep -qE '^OK +service vector-db.service +active$' <<<"$out" || fail "status does not show vector-db.service"
grep -qE '^OK +qdrant restore ' <<<"$out" || fail "status does not say that vector-db can be restored"
[ "$(points)" = 1 ] || fail "the restored collection does not hold one point"
[ "$(hand_files)" = "$hand_before" ] || fail "the restore changed qdrant's unit file, binary or config"
[ "$(q 'stat -c "%U:%G %a" /srv/vector-db/storage')" = "$owner" ] || fail "the new storage has another owner or mode"
[ "$(q 'systemctl show -P LoadState n8nctl-qdrant-restore')" = not-found ] || fail "the restore left its loader"
q '! ls /srv/vector-db/snapshots | grep -q "^n8nctl-restore"' || fail "the restore left its copy of the snapshot"
q 'ls -d /srv/vector-db/storage.pre-restore-* >/dev/null' || fail "the restore did not keep the old storage"
# The restart is known now; from here on it is left alone again.
x "$c" sh -c 'e2e-host untouched >/root/e2e/untouched.before'
adopted "restore with backup.qdrant"

# --- 13. undo without the old settings file --------------------------------------------------------
phase "13. /etc/default/n8n moved away: adopt --undo puts it back before it stops anything"
sh_in 'mv /etc/default/n8n /root/e2e/default.aside'
ctl undo-dry adopt --undo --dry-run
expect_code "adopt --undo --dry-run" 0
has "adopt --undo --dry-run" "/etc/default/n8n is missing and would come back from /var/backups/n8n/adopt-"
has "adopt --undo --dry-run" "dry run: nothing changed"
q 'test ! -e /etc/default/n8n' || fail "the dry run of the undo wrote the file"
adopted "the dry run of the undo"
undo undo-without-file
has "adopt --undo" "/etc/default/n8n was missing and is back, from /var/backups/n8n/adopt-"
sh_in '[ "$(stat -c "%U:%G %a" /etc/default/n8n)" = "root:root 600" ]
  cmp -s /etc/default/n8n /root/e2e/default.aside; rm /root/e2e/default.aside' ||
  fail "the settings file did not come back as it was"

phase "13. adopt again; a backup holds none of the copies kept aside"
adopt_ok adopt-again
[ "$(q 'ls /var/lib/n8n-before-adopt | wc -l')" -ge 2 ] || fail "the earlier copies are not kept aside"
sleep 1
ctl backup-again backup
expect_code "backup after undo and adopt" 0
no_old_copies "$(newest_backup)"

# --- 14. a failed undo -----------------------------------------------------------------------------
phase "14. an old unit that cannot start: adopt --undo puts n8c ctl's n8n back"
# Only the old n8n reads /etc/default/n8n: a flag there that node refuses lets it die at once. The
# hand unit has Restart=on-failure, so it runs into systemd's start limit, under the name that
# ctl's unit has too.
grep -q '^Restart=on-failure' <<<"$(q 'cat /var/backups/n8n/adopt-*/unit/etc/systemd/system/n8n.service')" ||
  fail "the old unit does not restart on failure"
sh_in "cp -a /etc/default/n8n /root/e2e/default.kept
  echo 'NODE_OPTIONS=--no-such-flag' >>/etc/default/n8n"
# repair_old: the cause is taken out again.
repair_old() { sh_in 'cp -a /root/e2e/default.kept /etc/default/n8n'; }
since="$(q 'date "+%F %T"')"
ctl undo-fails adopt --undo --yes
show_run
expect_code "an undo that cannot start the old n8n" 1
has "failed undo" "ERROR putting the old n8n back failed at \"start the old n8n.service and wait until n8n listens on port 5678\""
has "failed undo" "putting n8c ctl's n8n back"
has "failed undo" "then run \`sudo n8c ctl adopt --undo\` again"
has "failed undo" "ERROR adopt --undo failed; n8n runs from n8c ctl's n8n.service as before, and nothing was lost"
q "journalctl -u n8n --since '$since' -o cat --no-pager | grep -q 'Start request repeated too quickly'" ||
  fail "the old unit did not run into systemd's start limit: not the case to check"
adopted "the failed undo"
no_leftovers "the failed undo"
pid="$(q 'systemctl show -P MainPID n8n')"
ctl after-failed-undo adopt --yes
expect_code "adopt after a failed undo" 0
has "adopt after a failed undo" "nothing to adopt: this host is already managed"
[ "$(q 'systemctl show -P MainPID n8n')" = "$pid" ] && [ "$pid" -gt 0 ] ||
  fail "adopt after a failed undo restarted or stopped n8n"

# --- 14b. neither n8n starts ------------------------------------------------------------------------
phase "14b. neither n8n starts: the printed lines, run by hand as they are"
# The old n8n still cannot run; a drop-in keeps ctl's n8n.service from starting too.
block=/etc/systemd/system/n8n.service.d
# one_n8n WHAT: one n8n process, one listener, one enabled unit.
one_n8n() {
  [ "$(q "pgrep -fxc '(node /usr/bin/)?n8n start'")" = 1 ] || fail "$1: not exactly one n8n runs"
  [ "$(q 'ss -Htln sport = :5678 | wc -l')" = 1 ] || fail "$1: not exactly one listener on 5678"
  [ "$(q "systemctl list-unit-files --state=enabled --no-legend 'n8n*.service' | wc -l")" = 1 ] ||
    fail "$1: not exactly one n8n unit is enabled"
}
# neither LABEL: adopt --undo ends with the lines for hands.
neither() {
  sh_in "mkdir $block; printf '[Service]\nExecStartPre=/bin/false\n' >$block/e2e-block.conf; systemctl daemon-reload"
  ctl "$1" adopt --undo --yes
  grep -v '^run ' <<<"$out"
  expect_code "$1" 1
  has "$1" "ERROR that failed too, at \"start n8c ctl's n8n.service and wait until n8n is ready\""
  has "$1" "by hand, run as root, in this order"
  q '! systemctl is-active --quiet n8n' || fail "$1: n8n runs although neither should"
  sh_in "sed -n 's/^ERROR   //p' /root/captured/$1.out >/root/e2e/by-hand.sh; test -s /root/e2e/by-hand.sh
    rm $block/e2e-block.conf; rmdir $block"
}
# by_hand LABEL: the printed lines with sh, as root; a line with nothing to do may print an error.
by_hand() {
  run "$1" sh /root/e2e/by-hand.sh
  printf '%s\n' "$out"
  echo "  the lines ended with exit $code"
  n8n_ready
  one_n8n "$1"
  data_check
}
neither neither-1
by_hand by-hand-1
ctl after-by-hand adopt --yes
show_run
expect_code "adopt after the lines by hand" 0
has "adopt after the lines by hand" "the adoption stands"
adopted "adopt after the lines by hand"
no_leftovers "adopt after the lines by hand"
one_n8n "adopt after the lines by hand"

neither neither-2
repair_old
by_hand by-hand-2
undo undo-after-by-hand
one_n8n "adopt --undo after the lines by hand"

# --- 15. Ctrl-C after the stop ---------------------------------------------------------------------
phase "15. Ctrl-C after the old n8n was stopped: the run goes on to its end"
signalled sigint INT '^run   n8n user and folders'
expect_code "adopt with Ctrl-C after the stop" 0
has "adopt with Ctrl-C" "SIGINT: not stopping now, as n8n may be down; the run goes on until n8n runs again"
has "adopt with Ctrl-C" "adopt complete: "
adopted "adopt with Ctrl-C"

# --- 15b. a cut-off undo, and adopt to stay --------------------------------------------------------
phase "15b. kill -9 in adopt --undo; adopt stays with n8c ctl's n8n and copies nothing"
# Stands for what n8n wrote since the take-over, such as binary data.
q 'runuser -u n8n -- sh -c "echo written-after-adopt >/var/lib/n8n/.n8n/e2e-since-adopt"' ||
  fail "could not write as n8n"
earlier="$(q 'ls /var/lib/n8n-before-adopt')"
signalled kill-undo KILL '^run   start the old n8n.service' --undo
expect_code "the killed undo" 137
lacks "the killed undo" "adopt undone"
way="ERROR an \`adopt --undo\` has not finished; run \`sudo n8c ctl adopt --undo\` again to finish it, or \`sudo n8c ctl adopt\` to stay with n8c ctl's n8n"
for command in "install --yes" "backup"; do
  # shellcheck disable=SC2086
  ctl "cut-undo-${command%% *}" $command
  expect_code "$command over a cut-off undo" 1
  has "$command over a cut-off undo" "$way"
done
ctl cut-undo-status status
expect_code "status over a cut-off undo" 1
grep -qE '^FAIL unfinished adopt ' <<<"$out" || fail "status does not show the cut-off undo"
has "status over a cut-off undo" "${way#ERROR }"
ctl stay adopt --yes
show_run
expect_code "adopt after a cut-off undo" 0
has "adopt after a cut-off undo" "had finished, and its undo has not: this run stays with n8c ctl's n8n, copies nothing"
has "adopt after a cut-off undo" "what the old n8n wrote into /home/n8n/.n8n since the undo began stays there and is not carried"
has "adopt after a cut-off undo" "n8n runs from n8c ctl's n8n.service, and the adoption stands"
lacks "adopt after a cut-off undo" "copy /home/n8n/.n8n"
[ "$(q 'cat /var/lib/n8n/.n8n/e2e-since-adopt')" = written-after-adopt ] ||
  fail "what was written after the take-over is gone"
[ "$(q 'ls /var/lib/n8n-before-adopt')" = "$earlier" ] || fail "the folder was moved aside"
adopted "adopt after a cut-off undo"
no_leftovers "adopt after a cut-off undo"
q 'systemctl is-active --quiet n8nctl-backup.timer && systemctl is-enabled --quiet n8nctl-backup.timer' ||
  fail "the backup timer does not run after adopt stayed"

# --- 15c. a cut-off undo and an edited unit ---------------------------------------------------------
phase "15c. a unit edited during a cut-off undo: both commands refuse; the printed lines"
unit=/etc/systemd/system/n8n.service
signalled kill-undo-edit KILL '^run   start the old n8n.service' --undo
expect_code "the killed undo" 137
[ "$(x "$c" sha256sum $unit)" = "$old_unit" ] || fail "the old unit file is not back in its place"
# What the start that was under way does is over by then.
sleep 30
sh_in "echo '# edited by hand' >>$unit; systemctl daemon-reload"
# Unit files, mark, unit state and process: what a refusal must leave as they are.
undo_state() {
  q "sha256sum $unit* /var/lib/n8nctl/pending/*
    systemctl show -P ActiveState -P UnitFileState -P MainPID n8n; getent passwd n8n"
}
before="$(undo_state)"
for command in "adopt" "adopt --undo"; do
  # shellcheck disable=SC2086
  ctl "edited-${command##*[- ]}" $command --yes
  grep '^ERROR' <<<"$out" | cut -c1-200
  expect_code "$command over an edited unit" 1
  has "$command over an edited unit" "$unit is neither n8c ctl's unit nor the old one in the safety copy"
  has "$command over an edited unit" "stopped before changing anything"
  [ "$(undo_state)" = "$before" ] || fail "$command over an edited unit changed the host"
done
# Both printed lines, in their order: keep the original of the safety copy, then take the edited file.
lines="$(grep -oE '`sudo (cp|install) [^`]*`' <<<"$out" | tr -d '`' | sed 's/^sudo //')"
[ "$(wc -l <<<"$lines")" = 2 ] || fail "the two lines, cp and install, are not printed"
sh_in "$lines"
q 'ls /var/backups/n8n/adopt-*/unit/etc/systemd/system/n8n.service.original >/dev/null' ||
  fail "the original unit is not kept in the safety copy"
ctl edited-undo adopt --undo --yes
show_run
expect_code "adopt --undo after the printed lines" 0
has "adopt --undo after the printed lines" "adopt undone: the old n8n runs again from n8n.service"
[ "$(q "tail -1 $unit")" = "# edited by hand" ] || fail "--undo did not go back to the edited unit"
sh_in "sed -i '\$d' $unit; systemctl daemon-reload"
old_back "adopt --undo after the printed lines"

# --- 16. a killed run ------------------------------------------------------------------------------
# killed LABEL PATTERN: an adopt killed there leaves the mark, and the other commands say so.
killed() {
  signalled "$1" KILL "$2"
  expect_code "$1" 137
  lacks "$1" "adopt complete"
  local way="ERROR an adopt has not finished; run \`sudo n8c ctl adopt\` again to finish it, or \`sudo n8c ctl adopt --undo\` to go back"
  local command
  for command in "install --yes" "backup" "restore $b --yes" "upgrade $N8N_VERSION --yes" "rollback --yes"; do
    # shellcheck disable=SC2086
    ctl "$1-${command%% *}" $command
    expect_code "$command over a killed adopt" 1
    has "$command over a killed adopt" "$way"
  done
  ctl "$1-status" status
  grep '^FAIL' <<<"$out" || true
  expect_code "status over a killed adopt" 1
  grep -qE '^FAIL unfinished adopt ' <<<"$out" || fail "status does not show the unfinished adopt"
  has "status over a killed adopt" "${way#ERROR }"
  untouched_without_n8n "$1"
}
b="$(newest_backup)"
phase "16. kill -9 after the old n8n was stopped; a second adopt finishes"
killed kill-copy '^run   n8n user and folders'
[ "$(q 'systemctl is-active n8n' || true)" = inactive ] || fail "n8n runs although the run was killed before the start"
adopt_ok finish
has "the second adopt" "goes on with the adopt that began at "
no_leftovers "the second adopt"

phase "16. kill -9 at the start of the new n8n; adopt --undo goes back"
undo undo-before-kill-2
killed kill-start '^apply n8n service'
q 'test -e /var/lib/n8nctl/pending/n8n-restart' || fail "the killed run owes no restart of n8n: not the case to check"
ctl undo-killed adopt --undo --yes
show_run
expect_code "adopt --undo after a kill" 0
has "adopt --undo after a kill" "which had not finished"
has "adopt --undo after a kill" "adopt undone: the old n8n runs again from n8n.service"
old_back "adopt --undo after a kill"
q 'test ! -e /var/lib/n8nctl/pending/n8n-restart' || fail "the restart of n8n is still owed"
q 'test ! -e /var/lib/n8n/.n8n' || fail "ctl's copy was not set aside by the way back"

# --- 17. upgrade and rollback -----------------------------------------------------------------------
phase "17. upgrade to $TO and rollback on the adopted host; adopt --undo after an upgrade"
installed() { q "node -p \"require('/usr/lib/node_modules/n8n/package.json').version\""; }
adopt_ok adopt-for-upgrade
ctl upgrade upgrade "$TO" --yes
grep -E '^(run|ERROR|WARN|FAIL|upgrade|backup|all checks)' <<<"$out" | cut -c1-160 || true
expect_code "upgrade" 0
[ "$(installed)" = "$TO" ] || fail "upgrade put n8n $(installed) in place"
adopted "upgrade"
ctl rollback rollback --yes
grep -E '^(run|ERROR|WARN|FAIL|rollback|all checks)' <<<"$out" | cut -c1-160 || true
expect_code "rollback" 0
[ "$(installed)" = "$N8N_VERSION" ] || fail "rollback left n8n $(installed)"
adopted "rollback"
# The old n8n was the package in /usr, which an upgrade replaces: --undo goes back to the old unit, which
# then runs the new version on the same database, and says so.
ctl upgrade-again upgrade "$TO" --yes
expect_code "the second upgrade" 0
adopted "the second upgrade"
warns="WARN n8n was $N8N_VERSION at the take-over and is $TO now: the old n8n.service runs the same package, in /usr/lib/node_modules/n8n, and --undo does not change n8n's version"
ctl undo-upgraded-dry adopt --undo --dry-run
expect_code "the dry run of an undo after an upgrade" 0
has "the dry run of an undo after an upgrade" "$warns"
adopted "the dry run of an undo after an upgrade"
undo undo-upgraded
has "undo after an upgrade" "to the old n8n in n8n.service, which runs n8n $TO now"
has "undo after an upgrade" "$warns"
[ "$(installed)" = "$TO" ] || fail "adopt --undo changed n8n's version to $(installed)"

# --- 18. secrets ----------------------------------------------------------------------------------
stop_ps
phase "18. no secret in any output, log, journal, ps line or record"
x "$c" e2e-host secrets || fail "secret checks failed (see above)"

phase "e2e:ctl:adopt passed on Ubuntu $ubuntu ($arch)"

#!/usr/bin/env bash
# Adopt e2e of `n8c ctl` for a qdrant: a systemd Ubuntu container where n8n, its Postgres and a real qdrant
# with an API key were installed by hand (vector-db.service, a user of its own, data in relative paths).
# `n8c ctl adopt` takes over both in one run and then qdrant alone: the dry run, refusals, a failure after
# the old qdrant stopped, a take-over while a client writes without a pause, backup and restore,
# `adopt --undo`, kill -9 in the middle, and a qdrant without a key. About 10 to 15 minutes. The container
# is removed at the end (KEEP=1 keeps it after a failure).
#
#   npm run e2e:ctl:adopt-qdrant                 Ubuntu 24.04
#   UBUNTU=22.04 npm run e2e:ctl:adopt-qdrant    Ubuntu 22.04
set -euo pipefail
cd "$(dirname "$0")/../../.."

ubuntu="${UBUNTU:-24.04}"
case "$(uname -m)" in
  arm64 | aarch64) arch=aarch64 qdrant_sum=4220475986fafa389059360955f7998c8e95dfee4ceb13fb820938352d1979be ;;
  *) arch=x86_64 qdrant_sum=4df4cdfa9db20fcb49b470b35d0d001a9c4ec7ac28bfb3df4f24545524271e67 ;;
esac
QDRANT_URL="https://github.com/qdrant/qdrant/releases/download/v1.18.1/qdrant-$arch-unknown-linux-musl.tar.gz"
N8N_VERSION="$(sed -n 's/^  version: //p' test/e2e-ctl/install/config.yaml | head -1)"
# The Node.js major that `n8c ctl install` picks for that n8n; see the adopt suite.
NODE_MAJOR=24

image="n8c-ctl-e2e-install:$ubuntu"
c="n8c-ctl-e2e-adopt-qdrant-$$"
work="$(mktemp -d)"
cleanup() {
  local code=$?
  if [ "${KEEP:-}" = 1 ] && [ "$code" -ne 0 ]; then
    echo "KEEP=1: container left running: $c" >&2
  else
    docker rm -f "$c" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

started=$SECONDS
phase() { echo "== [$(((SECONDS - started) / 60))m$(((SECONDS - started) % 60))s] $*"; }
fail() {
  echo "e2e:ctl:adopt-qdrant FAILED: $1" >&2
  exit 1
}

# --- helpers ----------------------------------------------------------------------------------
x() { docker exec "$c" "$@"; }
# sh_in SCRIPT: a shell script in the container that stops at its first failure, with root's usual umask.
sh_in() { x bash -euo pipefail -c "umask 022; $1"; }
q() { x sh -c "$1"; }
retry() {
  local i
  for i in 1 2 3; do
    "$@" && return 0
    echo "  attempt $i failed: ${*: -1}" >&2
    sleep 30
  done
  return 1
}
out=""
code=0
# ctl LABEL ARGS...: the output in $out, with a copy in the container for the secret search, the code in $code.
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
show_run() { grep -E '^(ERROR|WARN|FAIL|goes|run |not done|adopt|safety|to go|what qdrant)' <<<"$out" | cut -c1-200 || true; }
n8n_ready() {
  for _ in $(seq 1 150); do
    x curl -sf --max-time 5 -o /dev/null http://127.0.0.1:5678/healthz/readiness && return 0
    sleep 2
  done
  fail "n8n did not become ready"
}

# --- 1. the hand-made host --------------------------------------------------------------------
phase "1. build the n8c server binary for $arch and boot a systemd Ubuntu $ubuntu host"
bash test/e2e-ctl/build.sh "$arch" "$work/n8c"
docker build -q --build-arg "UBUNTU=$ubuntu" -t "$image" test/e2e-ctl/install >/dev/null
docker run -d --name "$c" --hostname n8c-ctl-e2e --privileged --cgroupns=host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$image" >/dev/null
state=""
for _ in $(seq 1 60); do
  state="$(x systemctl is-system-running 2>/dev/null || true)"
  case "$state" in running | degraded) break ;; esac
  sleep 1
done
[ "$state" = running ] || fail "systemd did not reach running (state: '${state:-none}')"
x mkdir -p /root/captured /root/e2e /usr/local/lib/e2e
docker cp -q "$work/n8c" "$c:/usr/local/bin/n8c"
docker cp -q test/e2e-ctl/adopt-qdrant/writer.mjs "$c:/usr/local/lib/e2e/writer.mjs"
# Made-up secrets; none may show up in anything n8c ctl writes.
printf 'HandQdrantSECRET8w3z\n' >"$work/key"
docker cp -q "$work/key" "$c:/root/e2e/key"
sh_in 'chown root:root /usr/local/bin/n8c /root/e2e/key; chmod 755 /usr/local/bin/n8c; chmod 700 /root/e2e'

phase "1. Postgres, Node.js $NODE_MAJOR and n8n $N8N_VERSION by hand (several minutes)"
sh_in 'echo LANG=C.UTF-8 >/etc/default/locale'
retry sh_in "export DEBIAN_FRONTEND=noninteractive
  exec >/root/e2e/apt.log 2>&1
  apt-get -qq update; apt-get -qq install -y postgresql
  curl -fsSL https://deb.nodesource.com/setup_$NODE_MAJOR.x -o /root/e2e/nodesource-setup.sh
  bash /root/e2e/nodesource-setup.sh
  apt-get -qq install -y nodejs" || fail "Postgres and Node.js"
retry sh_in "HOME=/root npm install -g n8n@$N8N_VERSION >/root/e2e/npm.log 2>&1" || fail "npm install of n8n"
docker exec -i "$c" runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 <<'EOF'
CREATE ROLE n8n_user LOGIN PASSWORD 'HandDbSECRET9k2m';
CREATE DATABASE n8n OWNER n8n_user;
EOF
docker exec -i "$c" sh -c 'umask 077; cat >/etc/default/n8n' <<'EOF'
DB_TYPE=postgresdb
DB_POSTGRESDB_HOST=localhost
DB_POSTGRESDB_DATABASE=n8n
DB_POSTGRESDB_USER=n8n_user
DB_POSTGRESDB_PASSWORD=HandDbSECRET9k2m
N8N_LISTEN_ADDRESS=127.0.0.1
WEBHOOK_URL=https://n8n.example.test/
EOF
docker exec -i "$c" sh -c 'umask 022; cat >/etc/systemd/system/n8n-hand.service' <<'EOF'
[Unit]
Description=n8n
After=network.target postgresql.service

[Service]
User=n8n
EnvironmentFile=/etc/default/n8n
ExecStart=/usr/bin/n8n start
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF

phase "1. qdrant by hand: vector-db.service, a user of its own, an API key, relative folders"
retry x curl -fsSL -o /root/e2e/qdrant.tar.gz "$QDRANT_URL"
docker exec -i "$c" sh -c 'umask 022; mkdir -p /etc/vector-db; cat >/etc/vector-db/config.yaml' <<'EOF'
# qdrant, set up by hand
service:
  host: 127.0.0.1
  http_port: 6333
  grpc_port: 6334
  max_request_size_mb: 64
telemetry_disabled: true
EOF
docker exec -i "$c" sh -c 'umask 022; cat >/etc/systemd/system/vector-db.service' <<'EOF'
[Unit]
Description=Vector database
After=network.target

[Service]
User=vector
EnvironmentFile=/etc/vector-db/env
WorkingDirectory=/srv/vector-db
ExecStart=/opt/vector-db/qdrant --config-path /etc/vector-db/config.yaml
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
sh_in "echo '$qdrant_sum  /root/e2e/qdrant.tar.gz' | sha256sum -c --quiet
  useradd -m n8n; useradd -r vector; mkdir -p /opt/vector-db
  install -d -o vector -g vector -m 750 /srv/vector-db
  tar -xzf /root/e2e/qdrant.tar.gz -C /opt/vector-db qdrant; chown root:root /opt/vector-db/qdrant
  (umask 077; sed 's/^/QDRANT__SERVICE__API_KEY=/' /root/e2e/key >/etc/vector-db/env)
  systemctl daemon-reload; systemctl enable --quiet --now vector-db n8n-hand"

# api METHOD PATH [BODY]: qdrant's answer on 6333 to the key, which stays off every command line.
api() {
  docker exec -i "$c" sh -c '
    printf "header = \"api-key: %s\"\n" "$(cat /root/e2e/key)" >/root/e2e/curl.conf
    curl -s --max-time 20 -K /root/e2e/curl.conf -H "content-type: application/json" \
      -X "$1" "http://127.0.0.1:6333$2" ${3:+-d "$3"}' _ "$@"
}
qdrant_ready() {
  for _ in $(seq 1 60); do
    x curl -sf -o /dev/null http://127.0.0.1:6333/readyz && return 0
    sleep 1
  done
  fail "qdrant did not become ready"
}
put_point() { api PUT "/collections/hand/points?wait=true" "{\"points\":[{\"id\":$1,\"vector\":[0.5,0.25,0.125,1],\"payload\":{\"k\":\"$2\"}}]}" | grep -q '"completed"' || fail "point $1 was not stored"; }
# point ID TEXT: that point is there with that payload; no_point ID: it is not.
point() { api GET "/collections/hand/points/$1" | grep -qF "\"payload\":{\"k\":\"$2\"}" || fail "$3: point $1 is not there"; }
no_point() { api GET "/collections/hand/points/$1" | grep -qF '"result"' && fail "$2: point $1 is there"; return 0; }
without_key() { x curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:6333/collections; }

qdrant_ready
api PUT /collections/hand '{"vectors":{"size":4,"distance":"Dot"}}' >/dev/null
api POST /collections/aliases '{"actions":[{"create_alias":{"collection_name":"hand","alias_name":"by-alias"}}]}' >/dev/null
put_point 1 "by hand"
[ "$(without_key)" = 401 ] || fail "the hand qdrant answers without its key"
n8n_ready
# What a take-over must leave as it is. The data is looked at through the API of the old one after an undo.
old_files() {
  sh_in 'sha256sum /etc/systemd/system/vector-db.service /etc/vector-db/* /opt/vector-db/qdrant
    stat -c "%n %U:%G %a" /etc/vector-db/* /opt/vector-db/qdrant /srv/vector-db /srv/vector-db/storage'
}
old_before="$(old_files)"
units() { q 'for u in vector-db qdrant; do echo "$u $(systemctl is-enabled $u 2>/dev/null || true) $(systemctl is-active $u || true)"; done | tr "\n" ";"'; }

# taken LABEL: qdrant is n8c's, with the hand-made data, on the same port with the same key.
taken() {
  [ "$(units)" = "vector-db disabled inactive;qdrant enabled active;" ] || fail "$1: units are $(units)"
  [ "$(q 'systemctl show -P User qdrant')" = qdrant ] || fail "$1: qdrant does not run as qdrant"
  point 1 "by hand" "$1"
  api GET /aliases | grep -qF '"by-alias"' || fail "$1: the alias is gone"
  [ "$(without_key)" = 401 ] || fail "$1: qdrant answers without the key"
  x cmp -s /root/e2e/key /etc/qdrant/api-key || fail "$1: another key"
  [ "$(old_files)" = "$old_before" ] || fail "$1 changed the old qdrant's files"
  no_leftovers "$1"
}
# old_back LABEL: the old qdrant runs again as before.
old_back() {
  qdrant_ready
  case "$(units)" in "vector-db enabled active;qdrant "*"inactive;") ;; *) fail "$1: units are $(units)" ;; esac
  point 1 "by hand" "$1"
  [ "$(old_files)" = "$old_before" ] || fail "$1 changed the old qdrant's files"
  q 'test ! -e /etc/systemd/system/qdrant.service' || fail "$1: n8c's unit file is still there"
  no_leftovers "$1"
}
no_leftovers() {
  local left
  left="$(q 'ls -d /var/lib/n8nctl/pending/* /run/n8nctl-qdrant-* /srv/vector-db/snapshots/full-* \
    /var/lib/qdrant/snapshots/n8nctl-* 2>/dev/null | grep -v "\.tmp-" | tr "\n" " " || true')"
  [ -z "$left" ] || fail "$1 left: $left"
  [ -z "$(q "systemctl list-units --all --no-legend 'n8nctl-qdrant-*'")" ] || fail "$1 left a transient unit"
}
n8n_is_ctls() { [ "$(q 'systemctl is-active n8n')" = active ] && n8n_ready || fail "$1: n8n does not run from n8c ctl's unit"; }

# --- 2. discover, the plan, refusals ---------------------------------------------------------------
phase "2. discover, and its config with the two qdrant blocks swapped as its comment says"
ctl discover discover --output /root/discovered.yaml
expect_code discover 0
sh_in "install -d -m 700 /etc/n8nctl
  awk '/^nginx:/ { skip = 1; next } /^[^ #]/ { skip = 0 } !skip' /root/discovered.yaml |
    sed -e '/^# qdrant:\$/,/^\$/s/^# //' -e '/^  qdrant:\$/,\$d' -e 's/^  # \(schedule\|keep\): /  \1: /' >/etc/n8nctl/config.yaml
  sed -i 's/^  swapSize: .*/  swapSize: 0/; s/domain: .*/domain: n8n.example.test/' /etc/n8nctl/config.yaml
  chmod 600 /etc/n8nctl/config.yaml"
q 'tr -d "#\n" </root/discovered.yaml | tr -s " " | grep -q "To have .n8c ctl adopt. take this qdrant over with its data"' || fail "discover does not say how to take qdrant over"
x sh -c 'while :; do ps -eo args; sleep 0.1; done >>/root/captured/ps.log' &

phase "2. adopt --dry-run plans both, and changes nothing"
before="$(units)$(q 'systemctl show -P MainPID vector-db')"
ctl dry-run adopt --dry-run
echo "$out"
expect_code "the dry run" 0
for line in "found n8n $N8N_VERSION, run by the systemd unit n8n-hand.service" \
  "found qdrant 1.18.1, run by the systemd unit vector-db.service, on port 6333 (HTTP) and 6334 (gRPC)" \
  "found its data in /srv/vector-db/storage (" \
  "API key: the one that its clients use now is carried into /etc/qdrant/api-key" \
  "settings that qdrant has now and loses: service.max_request_size_mb" \
  "would stop and disable vector-db.service" "dry run: nothing changed"; do
  has "the dry run" "$line"
done
nothing() {
  [ "$(units)$(q 'systemctl show -P MainPID vector-db')" = "$before" ] || fail "$1 touched qdrant"
  q '! ls -d /etc/qdrant /var/lib/qdrant /usr/local/bin/qdrant /var/lib/n8nctl/state.json 2>/dev/null' || fail "$1 left something"
}
nothing "the dry run"
# refused LABEL MESSAGE SED: a real adopt with that change of the config refuses and changes nothing.
refused() {
  x sh -c 'sed "$1" /etc/n8nctl/config.yaml >/root/e2e/refused.yaml' _ "$3"
  ctl "$1" adopt --yes --config /root/e2e/refused.yaml
  grep '^ERROR' <<<"$out" | cut -c1-200 || true
  [ "$code" -ne 0 ] || fail "$1: not refused"
  has "$1" "$2"
  nothing "$1"
}
refused other-port "qdrant listens on port 6333, 6334, and qdrant.httpPort in the config is 7333" 's/httpPort: .*/httpPort: 7333/'
refused older-version "a snapshot does not load into an older qdrant" '/^qdrant:/,/^[a-z]/s/version: .*/version: 1.17.1/'
sh_in 'sed -i "s/host: 127.0.0.1/host: 0.0.0.0/" /etc/vector-db/config.yaml; systemctl restart vector-db'
qdrant_ready
before="$(units)$(q 'systemctl show -P MainPID vector-db')"
refused every-address "and n8c ctl's listens on 127.0.0.1 only" ''
sh_in 'sed -i "s/host: 0.0.0.0/host: 127.0.0.1/" /etc/vector-db/config.yaml; systemctl restart vector-db'
qdrant_ready

# --- 3. a failure after the old qdrant stopped ------------------------------------------------------
phase "3. both in one run; n8c's qdrant cannot run: n8n stays taken over, the old qdrant comes back by itself"
# From the stop on, the program in n8c's place is one that fails: the snapshot works, the load does not.
x sh -c 'until systemctl is-active -q n8nctl-qdrant-source || [ -e /root/e2e/stop-breaking ]; do sleep 0.02; done
  rm -f /usr/local/bin/qdrant; ln -s /bin/false /usr/local/bin/qdrant' &
breaker=$!
ctl broken adopt --yes
show_run
wait "$breaker"
expect_code "the broken take-over" 1
has "the broken take-over" "adopt complete: n8n $N8N_VERSION runs from n8c ctl's n8n.service"
has "the broken take-over" 'ERROR adopt failed at "load the snapshot into /var/lib/qdrant/storage"'
has "the broken take-over" "the old qdrant runs again from vector-db.service"
has "the broken take-over" "n8n is taken over and stays so"
old_back "the broken take-over"
n8n_is_ctls "the broken take-over"
sh_in 'rm /usr/local/bin/qdrant'

# --- 4. the take-over -------------------------------------------------------------------------------
phase "4. qdrant alone, while a client writes without a pause"
x sh -c 'echo $$ >/run/e2e-writer.pid; exec node /usr/local/lib/e2e/writer.mjs /root/e2e/acked /root/e2e/key' &
writer=$!
sleep 2
ctl adopt adopt --yes
show_run
sleep 1
q 'kill "$(cat /run/e2e-writer.pid)"'
wait "$writer" || true
expect_code adopt 0
has adopt "adopt complete: qdrant 1.18.1 runs from n8c ctl's qdrant.service, with the data of vector-db.service"
has adopt "to go back to the old qdrant: sudo n8c ctl adopt --undo"
taken adopt
# Every write that qdrant acknowledged is there: those before the stop, and those after the start.
last="$(q 'tail -1 /root/e2e/acked')"
n="$(q 'wc -l </root/e2e/acked')"
have="$(api POST /collections/hand/points/count '{"exact":true,"filter":{"must":[{"key":"n","range":{"gte":1000}}]}}' | sed -n 's/.*"count":\([0-9]*\).*/\1/p')"
[ "$n" -gt 50 ] && [ "$have" -ge "$n" ] || fail "the client had $n writes acknowledged (up to $last), and qdrant has $have"
echo "  ok   $n acknowledged writes, $have points of that client"
copy="$(sed -n 's/^safety copy: \([^ ]*\) .*/\1/p' <<<"$out")"
q "test -s $copy/qdrant.snapshot && test -s $copy/unit/etc/systemd/system/vector-db.service" ||
  fail "the safety copy lacks the snapshot or the unit file"
n8n_is_ctls adopt

phase "4. as install leaves a host: install --dry-run, backup, restore, status"
ctl install-dry install --dry-run
expect_code "install --dry-run" 0
has "install --dry-run" "dry run: 0 steps would run, "
ctl backup backup
expect_code backup 0
b="$(q 'ls /var/backups/n8n | grep "^2" | tail -1')"
q "test -s /var/backups/n8n/$b/qdrant.snapshot" || fail "the backup holds no qdrant snapshot"
put_point 2 "after the backup"
ctl restore restore "$b" --yes
grep -E '^(run|ERROR|restore|FAIL|all checks)' <<<"$out" | cut -c1-160
expect_code restore 0
no_point 2 restore
taken restore
ctl status status
expect_code status 0
has status "all checks passed"
ctl again adopt --yes
expect_code "a second adopt" 0
has "a second adopt" "nothing to adopt"
# backup.qdrant for that unit is explained.
x sh -c "awk '/^qdrant:/ { skip = 1; next } /^[^ #]/ { skip = 0 } !skip' /etc/n8nctl/config.yaml | sed 's#^backup:\$#backup:\n  qdrant:\n    unit: vector-db.service\n    storagePath: /srv/vector-db/storage\n    snapshotsPath: /srv/vector-db/snapshots#' >/root/e2e/hand.yaml"
ctl hand-block backup --config /root/e2e/hand.yaml
expect_code "backup.qdrant after the take-over" 1
has "backup.qdrant after the take-over" "n8c ctl adopt took the qdrant of vector-db.service over"

# --- 5. going back ----------------------------------------------------------------------------------
phase "5. adopt --undo: the old qdrant with its data; n8n stays"
put_point 3 "under n8c"
ctl undo adopt --undo --yes
show_run
expect_code "adopt --undo" 0
has "adopt --undo" "adopt undone: the old qdrant runs again from vector-db.service"
has "adopt --undo" "what qdrant stored since the take-over is not in the old one; it is in /var/lib/qdrant/storage"
has "adopt --undo" "n8n stays with n8c ctl"
old_back "adopt --undo"
no_point 3 "adopt --undo"
api GET "/collections/hand/points/$(q 'head -1 /root/e2e/acked')" | grep -q '"payload"' || fail "the old qdrant lacks what it had stored before the stop"
q 'test -d /var/lib/qdrant/storage/collections/hand' || fail "the data of n8c's qdrant is gone"
n8n_is_ctls "adopt --undo"

phase "5. an old qdrant that cannot start: --undo puts n8c's back"
ctl adopt-2 adopt --yes
expect_code "the second take-over" 0
has "the second take-over" "kept from an earlier take-over that was undone: /var/lib/qdrant/storage.before-adopt-"
taken "the second take-over"
put_point 4 "to keep"
sh_in 'cp -a /etc/vector-db/config.yaml /root/e2e/config.kept; echo "storage: 1" >>/etc/vector-db/config.yaml'
ctl undo-fails adopt --undo --yes
show_run
expect_code "an undo that cannot start the old qdrant" 1
has "the failed undo" "ERROR adopt --undo failed; qdrant runs from n8c ctl's qdrant.service as before, and nothing was lost"
sh_in 'cp -a /root/e2e/config.kept /etc/vector-db/config.yaml'
taken "the failed undo"
point 4 "to keep" "the failed undo"

# --- 6. kill -9 ------------------------------------------------------------------------------------
# killed PATTERN [OPTION]: `adopt [OPTION] --yes`, killed once a line of its output matches PATTERN.
killed() {
  docker exec "$c" bash -c 'n8c ctl adopt "${@:2}" --yes </dev/null >/root/captured/killed.out 2>&1 & pid=$!
    for _ in $(seq 6000); do grep -q -- "$1" /root/captured/killed.out && break; kill -0 $pid 2>/dev/null || break; sleep 0.02; done
    kill -9 $pid; wait $pid; exit 0' _ "$@" 2>/dev/null
  x grep -q "adopt complete\|adopt undone" /root/captured/killed.out && fail "the run was not killed in time"
  x test -e /var/lib/n8nctl/pending/adopt-qdrant || fail "the killed run left no mark"
  sleep 2 # what it had started ends
  local command
  for command in "install --yes" backup status; do
    # shellcheck disable=SC2086
    ctl "killed-${command%% *}" $command
    expect_code "$command over a killed run" 1
    has "$command over a killed run" "of qdrant has not finished; run \`sudo n8c ctl adopt"
  done
}
phase "6. kill -9 in the undo: adopt stays with n8c's qdrant and its data"
killed '^run   start the old vector-db.service' --undo
ctl stay adopt --yes
show_run
expect_code "adopt after a killed undo" 0
taken "adopt after a killed undo"
point 4 "to keep" "adopt after a killed undo"
ctl undo-2 adopt --undo --yes
expect_code "the undo after it" 0
old_back "the undo after it"

phase "6. kill -9 after the stop: adopt finishes, and --undo goes back"
killed '^run   load the snapshot into'
ctl finish adopt --yes
show_run
expect_code "adopt after a kill" 0
has "adopt after a kill" "goes on with the adopt of qdrant that began at"
taken "adopt after a kill"
ctl undo-3 adopt --undo --yes
expect_code "the undo after it" 0
killed '^run   snapshot of the old qdrant'
ctl undo-killed adopt --undo --yes
show_run
expect_code "adopt --undo after a kill" 0
old_back "adopt --undo after a kill"

# --- 7. a qdrant without a key ----------------------------------------------------------------------
phase "7. a qdrant without an API key gets one"
sh_in 'cp -a /etc/vector-db/env /root/e2e/env.kept; : >/etc/vector-db/env; rm -rf /etc/qdrant; systemctl restart vector-db'
qdrant_ready
[ "$(without_key)" = 200 ] || fail "the hand qdrant still wants a key"
ctl no-key adopt --yes
show_run
expect_code "adopt of a qdrant without a key" 0
has "adopt of a qdrant without a key" "WARN qdrant has no API key now, and n8c ctl's always has one"
[ "$(without_key)" = 401 ] || fail "n8c's qdrant answers without a key"
q 'cp /etc/qdrant/api-key /root/e2e/key; test "$(wc -c </root/e2e/key)" -eq 65' || fail "no new key"
point 1 "by hand" "adopt of a qdrant without a key"
x sh -c '! grep -rqF -f /root/e2e/key /root/captured /var/log/n8nctl' || fail "the new key shows"
ctl undo-no-key adopt --undo --yes
expect_code "its undo" 0
sh_in 'cp -a /root/e2e/env.kept /etc/vector-db/env; systemctl restart vector-db'
docker cp -q "$work/key" "$c:/root/e2e/key"
qdrant_ready

phase "7. --undo again takes n8n back"
ctl undo-n8n adopt --undo --yes
show_run
expect_code "the undo of n8n" 0
has "the undo of n8n" "adopt undone: the old n8n runs again from n8n-hand.service"
n8n_ready
old_back "the undo of n8n"

# --- 8. secrets -------------------------------------------------------------------------------------
phase "8. no secret in any output, log, journal, ps line or record"
q 'journalctl -o cat --no-pager >/root/e2e/journal.txt; test -s /root/captured/ps.log' || fail "no ps samples"
for secret in HandQdrantSECRET8w3z HandDbSECRET9k2m; do
  hits="$(printf '%s\n' "$secret" | docker exec -i "$c" sh -c 'grep -rlF -f - /root/captured /var/log/n8nctl /root/e2e/journal.txt \
    /etc/n8nctl/config.yaml /var/lib/n8nctl /var/backups/n8n/adopt-*/adopt.json || true')"
  [ -z "$hits" ] || fail "the secret ${secret%%SECRET*} is in: $hits"
done

phase "e2e:ctl:adopt-qdrant passed on Ubuntu $ubuntu ($arch)"

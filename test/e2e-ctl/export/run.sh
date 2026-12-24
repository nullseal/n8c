#!/usr/bin/env bash
# Export e2e of `n8c ctl`: two systemd Ubuntu containers. On the first, n8n was installed by hand:
# Postgres from apt, Node.js from NodeSource's setup script, real n8n from npm under a hand-written
# unit, run by a user of its own, with a database role whose name n8c ctl does not take. n8n holds
# real data: an owner, an API key, a workflow and a credential, and a file in its folder.
# `n8c ctl export` writes its backup there, after refusals, a dry run and an export that fails, and
# the host must be as before. The second container is clean: `n8c ctl install` with the config that
# `discover` printed on the first, the folder copied over, `n8c ctl restore`, and all of the data must
# be there. Slow (about 10-15 minutes, mostly the two npm installs of n8n). The containers are removed
# at the end (KEEP=1 keeps them after a failure).
#
#   npm run e2e:ctl:export                 Ubuntu 24.04
#   UBUNTU=22.04 npm run e2e:ctl:export    Ubuntu 22.04
set -euo pipefail
cd "$(dirname "$0")/../../.."

ubuntu="${UBUNTU:-24.04}"
case "$(uname -m)" in
  arm64 | aarch64) arch=aarch64 ;;
  *) arch=x86_64 ;;
esac
# The n8n version of the install e2e's config, and the Node.js major that n8c picks for it (see the
# adopt e2e).
N8N_VERSION="$(sed -n 's/^  version: //p' test/e2e-ctl/install/config.yaml | head -1)"
NODE_MAJOR=24
DIR=/var/backups/n8n
# Not a name for postgres.user, so the export has to give the role another one.
ROLE=Hand-N8N

image="n8c-ctl-e2e-install:$ubuntu"
tag="n8c-ctl-e2e-export-$$"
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
  echo "e2e:ctl:export FAILED: $1" >&2
  exit 1
}

# --- build ------------------------------------------------------------------------------------
phase "build the n8c server binary for $arch and the Ubuntu $ubuntu image"
bash test/e2e-ctl/build.sh "$arch" "$work/n8c"
docker build -q --build-arg "UBUNTU=$ubuntu" -t "$image" test/e2e-ctl/install >/dev/null

# Made-up secrets; none may show up in anything n8c ctl prints or logs.
cat >"$work/markers" <<'EOF'
dbPassword=HandDbSECRET9k2m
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
# sh_in NAME SCRIPT: a shell script in the container that stops at its first failure, with root's
# usual umask: docker exec may give 0000, and a hand install has no world-writable files.
sh_in() { x "$1" bash -euo pipefail -c "umask 022; $2"; }
# A download can fail once and work a minute later.
retry() {
  local i
  for i in 1 2 3; do
    "$@" && return 0
    echo "  attempt $i failed" >&2
    sleep 30
  done
  return 1
}

boot() {
  local c="$tag-$1" state=""
  containers="$containers $c"
  docker run -d --name "$c" --hostname n8c-ctl-e2e --privileged --cgroupns=host \
    -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$image" >/dev/null
  for _ in $(seq 1 60); do
    state="$(x "$c" systemctl is-system-running 2>/dev/null || true)"
    case "$state" in running | degraded) break ;; esac
    sleep 1
  done
  [ "$state" = "running" ] || fail "$c: systemd did not reach running (state: '${state:-none}')"
  x "$c" mkdir -p /root/captured /root/e2e /usr/local/lib/e2e
  docker cp -q "$work/n8c" "$c:/usr/local/bin/n8c"
  docker cp -q test/e2e-ctl/install/inspect.sh "$c:/usr/local/sbin/e2e-inspect"
  docker cp -q test/e2e-ctl/adopt/data.mjs "$c:/usr/local/lib/e2e/data.mjs"
  docker cp -q "$work/markers" "$c:/root/e2e/markers"
  x "$c" sh -c 'chown root:root /usr/local/bin/n8c /root/e2e/markers && chmod 755 /usr/local/bin/n8c &&
    chmod 700 /root/e2e && chmod 600 /root/e2e/markers'
}

# ctl NAME LABEL ARGS...: run `n8c ctl ARGS`; its combined output in $out (and a copy in the
# container for the secret search), its exit code in $code.
out=""
code=0
ctl() {
  local c=$1 label=$2
  shift 2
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
watch_ps() { x "$1" sh -c 'echo $$ >/run/e2e-ps.pid; exec /usr/local/sbin/e2e-inspect watch-ps' & }
stop_ps() { x "$1" sh -c 'kill "$(cat /run/e2e-ps.pid)"' || true; wait "$ps_job" || true; }
n8n_ready() {
  for _ in $(seq 1 150); do
    x "$1" curl -sf --max-time 5 -o /dev/null http://127.0.0.1:5678/healthz/readiness && return 0
    sleep 2
  done
  x "$1" journalctl -u n8n -o cat --no-pager | tail -30 >&2
  fail "n8n did not become ready"
}
data_check() { x "$1" node /usr/local/lib/e2e/data.mjs check || fail "n8n's data is not all there"; }
# psql_in NAME DATABASE SQL: as Postgres's superuser.
psql_in() { x "$1" runuser -u postgres -- psql -X -q -A -t -v ON_ERROR_STOP=1 -d "$2" -c "$3"; }

old="$tag-old"
new="$tag-new"
phase "boot two systemd Ubuntu $ubuntu hosts with the n8c binary"
boot old
boot new

# --- 1. the host by hand ----------------------------------------------------------------------------
phase "1. by hand: Postgres, Node.js $NODE_MAJOR and n8n $N8N_VERSION (several minutes)"
# A server has a UTF-8 locale; without one the container's cluster would be SQL_ASCII.
sh_in "$old" 'echo LANG=C.UTF-8 >/etc/default/locale'
retry sh_in "$old" "export DEBIAN_FRONTEND=noninteractive
  exec >>/root/e2e/setup.log 2>&1
  apt-get -qq update
  apt-get -qq install -y postgresql
  curl -fsSL https://deb.nodesource.com/setup_$NODE_MAJOR.x -o /root/e2e/nodesource-setup.sh
  bash /root/e2e/nodesource-setup.sh
  apt-get -qq install -y nodejs
  HOME=/root npm install -g n8n@$N8N_VERSION" || {
  x "$old" tail -30 /root/e2e/setup.log >&2
  fail "the setup by hand"
}
# Passwords go to psql on stdin, never on a command line. An own role, but not the database's owner.
docker exec -i "$old" runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 <<EOF
CREATE ROLE "$ROLE" LOGIN PASSWORD '$(marker dbPassword)';
CREATE DATABASE flows;
\\connect flows
GRANT ALL ON SCHEMA public TO "$ROLE";
EOF
sh_in "$old" 'useradd -m hand'
# No encryption key: n8n writes its own into /home/hand/.n8n/config at its first start.
# N8N_LISTEN_ADDRESS: n8n's default is ::, and the container has no IPv6.
cat >"$work/n8n.default" <<EOF
DB_TYPE=postgresdb
DB_POSTGRESDB_HOST=localhost
DB_POSTGRESDB_DATABASE=flows
DB_POSTGRESDB_USER=$ROLE
DB_POSTGRESDB_PASSWORD=$(marker dbPassword)
N8N_PORT=5678
N8N_LISTEN_ADDRESS=127.0.0.1
N8N_HOST=n8n.example.test
N8N_PROTOCOL=https
WEBHOOK_URL=https://n8n.example.test/
GENERIC_TIMEZONE=Europe/Berlin
N8N_RUNNERS_AUTH_TOKEN=$(marker token)
HAND_SETTING=1
EOF
cat >"$work/n8n.service" <<'EOF'
[Unit]
Description=n8n
After=network.target postgresql.service

[Service]
Type=simple
User=hand
EnvironmentFile=/etc/default/n8n
ExecStart=/usr/bin/n8n start
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
docker cp -q "$work/n8n.default" "$old:/etc/default/n8n"
docker cp -q "$work/n8n.service" "$old:/etc/systemd/system/n8n.service"
sh_in "$old" 'chown root:root /etc/default/n8n /etc/systemd/system/n8n.service
  chmod 600 /etc/default/n8n; chmod 644 /etc/systemd/system/n8n.service
  systemctl daemon-reload; systemctl enable --quiet --now n8n'
n8n_ready "$old"

phase "2. real data in n8n: owner, API key, credential, workflow, a file in its folder"
x "$old" node /usr/local/lib/e2e/data.mjs seed || fail "seeding n8n failed"
sh_in "$old" 'install -d -o hand -g hand -m 700 /home/hand/.n8n/storage
  printf "a binary\n" >/home/hand/.n8n/storage/e2e-file
  chown hand:hand /home/hand/.n8n/storage/e2e-file; chmod 640 /home/hand/.n8n/storage/e2e-file
  ln -s storage/e2e-file /home/hand/.n8n/e2e-link'
data_check "$old"
# So that a qdrant runs, as far as `ps` shows.
docker exec -d "$old" bash -c 'exec -a /opt/vector-db/qdrant sleep 3600'

# --- 3. the config for the new host -------------------------------------------------------------------
phase "3. discover on the old host; its config, completed, for the new one, which installs meanwhile"
ctl "$old" discover discover --output /root/discovered.yaml
expect_code discover 0
has discover "1 value to fill in: postgres.user"
x "$old" cat /root/discovered.yaml |
  awk '/^(qdrant|nginx):/ { skip = 1; next } /^[^ #]/ { skip = 0 } !skip' |
  sed 's/"FILL IN"$/n8n_user/' >"$work/config.yaml"
grep -qE '^  user: n8n_user$' "$work/config.yaml" || fail "the config lacks postgres.user"
printf "n8nEnv:\n  N8N_RUNNERS_AUTH_TOKEN: '%s'\n" "$(marker token)" >"$work/secrets.yaml"
x "$new" install -d -m 700 /etc/n8nctl
docker cp -q "$work/config.yaml" "$new:/etc/n8nctl/config.yaml"
docker cp -q "$work/secrets.yaml" "$new:/etc/n8nctl/secrets.yaml"
x "$new" sh -c 'chown root:root /etc/n8nctl/* && chmod 600 /etc/n8nctl/*'
docker exec "$new" n8c ctl install --yes >"$work/install.out" 2>&1 </dev/null &
install_job=$!

# --- 4. export ---------------------------------------------------------------------------------------
# Everything on the old host that an export must leave alone: every file outside n8n's own folder (n8n
# writes there), Postgres's data, logs, this suite's folders and the export's; the processes with
# their start; and what Postgres says about roles, databases, tables and logins.
old_state() {
  sh_in "$old" '
    find / -xdev \( -path /proc -o -path /sys -o -path /run -o -path /tmp -o -path /home/hand/.n8n \
      -o -path /var/lib/postgresql -o -path /var/log -o -path /root/captured -o -path /root/e2e \
      -o -path /var/backups \) -prune -o -printf "%p %y %m %u:%g %s %T@ %l\n" |
      sed "s|^\(/ d .*\) [0-9.]* $|\1|" | sort # docker cp changes the time of / itself
    find /home/hand/.n8n -maxdepth 1 -printf "%p %y %m %u:%g %l\n" | sort
    sha256sum /home/hand/.n8n/config /home/hand/.n8n/storage/e2e-file /etc/postgresql/*/main/pg_hba.conf
    for u in n8n $(systemctl list-units --plain --no-legend "postgresql@*" | cut -d" " -f1); do
      systemctl show -P Id,MainPID,ActiveEnterTimestamp,NRestarts,UnitFileState "$u"
    done
    getent passwd; getent group'
  psql_in "$old" flows "SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin,
    md5(rolpassword) FROM pg_authid ORDER BY 1"
  psql_in "$old" flows "SELECT datname, pg_get_userbyid(datdba), datacl FROM pg_database ORDER BY 1"
  psql_in "$old" flows "SELECT schemaname, tablename, tableowner FROM pg_tables ORDER BY 1, 2"
}
old_unchanged() {
  old_state >"$work/after"
  diff "$work/before" "$work/after" >&2 || fail "$1 changed the old host"
}
exports() { x "$old" sh -c "ls $DIR 2>/dev/null || true"; }
old_state >"$work/before"
[ "$(wc -l <"$work/before")" -gt 10000 ] || fail "the picture of the old host is too small"
refused() {
  local label=$1 want=$2
  shift 2
  ctl "$old" "$label" export "$@"
  expect_code "$label" 1
  has "$label" "$want"
  has "$label" "ERROR export stopped before writing anything"
  [ -z "$(exports)" ] || fail "$label: a refused export left something in $DIR"
  echo "  ok   $label"
}

phase "4. export: refusals, a dry run and one that fails leave nothing"
refused export-open "is a folder in which other users can write" --output /tmp
refused export-below-a-user "/home/hand belongs to hand" --output /home/hand/out
psql_in "$old" flows "CREATE EXTENSION pg_stat_statements"
refused export-extension "uses the extension pg_stat_statements, which only a superuser"
psql_in "$old" flows "DROP EXTENSION pg_stat_statements"
ctl "$old" export-dry export --dry-run
expect_code "export --dry-run" 0
has "export --dry-run" "dry run: nothing written"
[ -z "$(exports)" ] || fail "the dry run wrote something"
psql_in "$old" flows "CREATE TABLE not_n8ns (id int)"
ctl "$old" export-denied export
expect_code "export of a table that n8n's role cannot read" 1
has "export of a table that n8n's role cannot read" "permission denied for table not_n8ns"
has "export of a table that n8n's role cannot read" "is removed; n8n runs as before"
[ -z "$(exports)" ] || fail "the failed export left something in $DIR"
psql_in "$old" flows "DROP TABLE not_n8ns"
echo "  ok   a dry run and a failed export"

phase "5. export: a backup of n8c's own form, and the old host as before"
watch_ps "$old"
ps_job=$!
ctl "$old" export export
stop_ps "$old"
echo "$out" | sed 's/^/  /'
expect_code export 0
has export "export complete: $DIR/"
has export "WARN the database user is $ROLE here and n8n_user in the export"
has export "WARN a qdrant runs on this host"
has export "not in the export: HAND_SETTING"
name="$(exports)"
grep -qE "^[0-9]{8}T[0-9]{6}Z_${N8N_VERSION//./\\.}$" <<<"$name" || fail "the export is '$name'"
has export "sudo n8c ctl restore $name"
has export "keep n8n.port 5678 and n8n.listenAddress 127.0.0.1"
sh_in "$old" "
  cd $DIR/$name
  [ \"\$(stat -c '%U:%G %a' .)\" = 'root:root 700' ]
  [ \"\$(ls | paste -sd' ' -)\" = 'db.dump etc-n8n.tar.gz manifest.json var-lib-n8n.tar.gz' ]
  for f in *; do [ \"\$(stat -c '%U:%G %a' \$f)\" = 'root:root 600' ]; done
  grep -q '\"status\": \"complete\"' manifest.json
" || fail "the export's folder is not as it should be"
old_unchanged "the export"
data_check "$old"
echo "  ok   $name; files, processes, roles, owners and logins of the old host are as before"

# --- 6. the new host -----------------------------------------------------------------------------------
phase "6. the clean host: install with discover's config"
wait "$install_job" || true
docker cp -q "$work/install.out" "$new:/root/captured/install.out"
out="$(cat "$work/install.out")"
grep -E '^(ERROR|FAIL|WARN|install:|all checks)' <<<"$out" | cut -c1-140 || true
grep -E '^(ERROR|FAIL)' <<<"$out" && fail "install on the clean host"
has "install" "install: "
newkey="$(x "$new" sha256sum /etc/n8n/encryption-key)"

phase "7. the folder copied over; restore"
docker cp -q "$old:$DIR/$name" "$work/$name"
docker cp -q "$old:/root/e2e/facts.json" "$work/facts.json"
docker cp -q "$work/$name" "$new:$DIR/$name"
docker cp -q "$work/facts.json" "$new:/root/e2e/facts.json"
x "$new" sh -c "chown -R root:root $DIR/$name /root/e2e && chmod 700 $DIR/$name &&
  chmod 600 $DIR/$name/* /root/e2e/facts.json"
x "$old" systemctl stop n8n
watch_ps "$new"
ps_job=$!
ctl "$new" restore restore "$name" --yes
stop_ps "$new"
grep -E '^(run|ERROR|kept|restore|NOTE|FAIL|all checks)' <<<"$out" | cut -c1-140
expect_code restore 0
has restore "restore complete from $name"
has restore "all checks passed"

phase "8. the owner, the workflow, the credential, the API key and the files are on the new host"
n8n_ready "$new"
data_check "$new"
[ "$(x "$new" sha256sum /etc/n8n/encryption-key)" != "$newkey" ] || fail "the new host kept its own key"
sh_in "$new" '
  key="$(sed -n "s/.*\"encryptionKey\": *\"\([^\"]*\)\".*/\1/p" /var/lib/n8n/.n8n/config)"
  [ "$key" = "$(cat /etc/n8n/encryption-key)" ]
  is() { [ "$(stat -c "%U:%G %a" "$1")" = "$2" ] || { echo "$1: $(stat -c "%U:%G %a" "$1")" >&2; exit 1; }; }
  is /etc/n8n "root:n8n 750"; is /etc/n8n/n8n.env "root:root 600"; is /etc/n8n/encryption-key "root:root 600"
  is /var/lib/n8n "n8n:n8n 750"; is /var/lib/n8n/.n8n/storage/e2e-file "n8n:n8n 640"
  [ "$(cat /var/lib/n8n/.n8n/e2e-link)" = "a binary" ]
  [ -z "$(find /var/lib/n8n ! -user n8n -o ! -group n8n)" ]' ||
  fail "n8n's folders on the new host are not as they should be"
echo "  ok   n8n's key and files, with the owners and modes of n8c's own"
owners="$(psql_in "$new" flows "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'public'")"
[ "$owners" = n8n_user ] || fail "tables on the new host belong to: $owners"
[ "$(psql_in "$new" flows "SELECT rolsuper FROM pg_roles WHERE rolname = 'n8n_user'")" = f ] ||
  fail "n8n's role on the new host is a superuser"
echo "  ok   every table belongs to n8n_user"
ctl "$new" install-again install --yes
expect_code "install after the restore" 0
has "install after the restore" "install: 0 steps applied"
echo "  ok   install afterwards applies nothing: the export's settings are those of the config"
ctl "$new" backup backup
expect_code "backup on the new host" 0
has "backup on the new host" "backup complete: "

# --- 9. secrets -------------------------------------------------------------------------------------------
phase "9. no secret in any output, log, journal or ps line"
key="$(x "$old" sed -n 's/.*"encryptionKey": *"\([^"]*\)".*/\1/p' /home/hand/.n8n/config)"
api="$(sed -n 's/.*"apiKey":"\([^"]*\)".*/\1/p' "$work/facts.json")"
{
  marker dbPassword
  marker ownerPassword
  marker credentialValue
  marker token
  echo "$key"
  echo "$api"
} >"$work/patterns"
[ "$(awk 'length($0) >= 8' "$work/patterns" | wc -l)" = 6 ] || fail "could not read every secret"
for c in "$old" "$new"; do
  docker cp -q "$work/patterns" "$c:/root/e2e/patterns"
  x "$c" sh -c 'journalctl -o cat --no-pager >/root/captured/journal.txt; [ -s /root/captured/ps.log ]' ||
    fail "$c: no ps samples were taken"
  hits="$(x "$c" sh -c 'ls -d /root/captured /root/discovered.yaml /var/log/n8nctl /var/log/postgresql \
    /etc/n8nctl/config.yaml /var/lib/n8nctl '"$DIR"'/*/manifest.json 2>/dev/null |
    xargs grep -rlF -f /root/e2e/patterns' || true)"
  [ -z "$hits" ] || fail "a secret is in: $hits"
done
echo "  ok   none of 6 secrets on either host"

phase "e2e:ctl:export passed on Ubuntu $ubuntu ($arch)"

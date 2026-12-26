#!/usr/bin/env bash
# Backup e2e of `n8c ctl`: a real install (Postgres, Node.js, real n8n, qdrant; no nginx block,
# n8n behind a proxy on another host) in a systemd Ubuntu container, then backup, retention,
# a failed backup, restore (full and --db-only), restore refusals, a failed pg_restore, a
# restore onto a freshly installed second host, and a config without schedule and keep. Slow (about 10-20 minutes). Every container it
# starts is removed at the end (KEEP=1 keeps them after a failure).
#
#   npm run e2e:ctl:backup                 Ubuntu 24.04
#   UBUNTU=22.04 npm run e2e:ctl:backup    Ubuntu 22.04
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
# n8c's version, which backup manifests carry in their field n8nctlVersion.
version="$(node -p 'require("./package.json").version')"

image="n8c-ctl-e2e-install:$ubuntu"
tag="n8c-ctl-e2e-backup-$$"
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
  echo "e2e:ctl:backup FAILED: $1" >&2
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
sed 's/^  keep: 7$/  keep: 2/' "$work/config.yaml" >"$work/config-keep2.yaml"
grep -q '^  keep: 2$' "$work/config-keep2.yaml" || fail "could not write the keep 2 config"
sed '/^  keep: /d; /^  schedule: /d' "$work/config.yaml" >"$work/config-by-hand.yaml"
grep -qE '^  (keep|schedule):' "$work/config-by-hand.yaml" && fail "could not write the config without a schedule"
printf '%s\n' "smtpPassword: '$SMTP_DUMMY'" >"$work/secrets.yaml"

# --- helpers ----------------------------------------------------------------------------------
x() {
  local c=$1
  shift
  docker exec "$c" "$@"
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
  docker cp -q "$work/n8c" "$c:/usr/local/bin/n8c"
  docker cp -q test/e2e-ctl/install/inspect.sh "$c:/usr/local/sbin/e2e-inspect"
  docker cp -q test/e2e-ctl/backup/data.sh "$c:/usr/local/sbin/e2e-data"
  x "$c" mkdir -p /etc/n8nctl /root/captured
  docker cp -q "$work/secrets.yaml" "$c:/etc/n8nctl/secrets.yaml"
  x "$c" sh -c 'chown root:root /etc/n8nctl/secrets.yaml && chmod 600 /etc/n8nctl/secrets.yaml'
  use_config "$c" config.yaml
}

use_config() { docker cp -q "$work/$2" "$1:/etc/n8nctl/config.yaml"; }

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

# Backup folder names in the container, oldest first.
backups() { x "$1" sh -c "ls $DIR | grep -E '^[0-9]{8}T[0-9]{6}Z_' || true"; }
manifest_status() { x "$1" sed -n 's/^  "status": "\(.*\)",$/\1/p' "$DIR/$2/manifest.json"; }
# The state of the services, to see that a backup restarted nothing.
# This host has no nginx; its lines (pgrep -P 0 there) change all the time.
stamps() { x "$1" /usr/local/sbin/e2e-inspect stamps | grep -v "^nginx"; }
watch_ps() { x "$1" sh -c 'echo $$ >/run/e2e-ps.pid; exec /usr/local/sbin/e2e-inspect watch-ps' & }
stop_ps() { x "$1" sh -c 'kill "$(cat /run/e2e-ps.pid)"' || true; wait || true; }
# Snapshot of everything a refused run must not change.
host_state() {
  x "$1" sh -c "e2e-data dbs; e2e-data rows; ls -a /etc /var/lib /var/lib/qdrant $DIR; systemctl is-active n8n qdrant || true"
}

# --- install ------------------------------------------------------------------------------------
main="$tag-main"
boot main
phase "install --yes (no nginx block)"
watch_ps "$main"
ctl "$main" install install --yes
stop_ps "$main"
grep -E '^(ERROR|FAIL|WARN|install:|all checks)' <<<"$out" | cut -c1-120
has "install" "WARN newest backup              no backups yet; the backup timer has not run"
grep -E '^FAIL' <<<"$out" && fail "install: a check failed"

# --- 1. dry run ---------------------------------------------------------------------------------
phase "1. backup --dry-run writes nothing and takes no lock"
before="$(x "$main" sh -c "ls -la $DIR /var/lib/qdrant/snapshots; ls /var/log/n8nctl")"
ctl "$main" backup-dry backup --dry-run
expect_code "backup dry run" 0
has "backup dry run" "would postgres: db.dump"
has "backup dry run" "dry run: nothing written"
[ "$(x "$main" sh -c "ls -la $DIR /var/lib/qdrant/snapshots; ls /var/log/n8nctl")" = "$before" ] ||
  fail "the dry run changed something"

# --- 2. seed, 3. backup -------------------------------------------------------------------------
phase "2. seed a marker table, a file and a qdrant collection"
x "$main" e2e-data seed || fail "seeding failed"

phase "3. backup: five files, root-only, complete manifest, nothing restarted"
st="$(stamps "$main")"
ctl "$main" backup1 backup
expect_code "backup" 0
echo "$out" | sed 's/^/  /'
has "backup" "backup complete: "
b1="$(backups "$main" | tail -1)"
[ "$(stamps "$main")" = "$st" ] || fail "the backup restarted a service"
x "$main" sh -c "
  set -e
  cd $DIR/$b1
  [ \"\$(stat -c '%U:%G %a' .)\" = 'root:root 700' ]
  for f in manifest.json db.dump etc-n8n.tar.gz var-lib-n8n.tar.gz qdrant.snapshot; do
    [ \"\$(stat -c '%U:%G %a' \$f)\" = 'root:root 600' ] || { echo \"\$f: \$(stat -c '%U:%G %a' \$f)\"; exit 1; }
  done
  [ \$(ls | wc -l) = 5 ]
  for f in db.dump etc-n8n.tar.gz var-lib-n8n.tar.gz qdrant.snapshot; do
    sum=\$(sha256sum \$f | cut -d' ' -f1)
    grep -q \"\$sum\" manifest.json || { echo \"\$f: sha256 not in the manifest\"; exit 1; }
  done
  pg_restore -l db.dump | grep -q 'TABLE DATA public e2e_marker'
  tar -tzf etc-n8n.tar.gz | grep -qx 'etc/n8n/./encryption-key'
  tar -tzf var-lib-n8n.tar.gz | grep -qx 'var/lib/n8n/./e2e-marker'
  tar -tf qdrant.snapshot | grep -q '^e2e-'
" || fail "the backup folder is not as it should be"
left="$(x "$main" find /var/lib/qdrant/snapshots -type f)"
[ -z "$left" ] || fail "files left in /var/lib/qdrant/snapshots: $left"
[ "$(manifest_status "$main" "$b1")" = complete ] || fail "manifest not complete"
x "$main" grep -qxF "  \"n8nctlVersion\": \"$version\"," "$DIR/$b1/manifest.json" ||
  fail "the manifest's n8nctlVersion is not n8c's version $version"
echo "  ok   $b1: five root:root 600 files in a 700 folder; checksums, dump, archives, snapshot read"
echo "  ok   the manifest's n8nctlVersion is n8c's version, $version"

# --- 4. status ----------------------------------------------------------------------------------
phase "4. status passes every check now"
ctl "$main" status-after-backup status
grep -v '^OK' <<<"$out" || true
expect_code "status after a backup" 0
has "status after a backup" "OK   newest backup              $b1, 0 hours old"

# --- 5. the timer's service ----------------------------------------------------------------------
phase "5. the backup service that install wrote makes a backup"
sleep 1
x "$main" systemctl start n8nctl-backup.service || {
  x "$main" journalctl -u n8nctl-backup --no-pager | tail -20 >&2
  fail "n8nctl-backup.service failed"
}
b2="$(backups "$main" | tail -1)"
[ "$b2" != "$b1" ] && [ "$(manifest_status "$main" "$b2")" = complete ] ||
  fail "the service wrote no complete backup"
echo "  ok   n8nctl-backup.service wrote $b2"

# --- 6. a failed backup ---------------------------------------------------------------------------
phase "6. qdrant stopped: the backup fails, stays incomplete, status fails"
x "$main" systemctl stop qdrant
sleep 1
ctl "$main" backup-noqdrant backup
expect_code "backup without qdrant" 1
has "backup without qdrant" "ERROR preflight: qdrant is not ready"
[ "$(backups "$main" | tail -1)" = "$b2" ] || fail "a refused backup left a folder"
# A failure halfway: qdrant answers its readiness but not the snapshot (stopped mid-run).
x "$main" systemctl start qdrant
for _ in $(seq 1 30); do x "$main" curl -sf -o /dev/null http://127.0.0.1:6333/readyz && break || sleep 1; done
x "$main" sh -c 'mv /var/lib/qdrant/snapshots /var/lib/qdrant/snapshots.e2e && touch /var/lib/qdrant/snapshots'
sleep 1
ctl "$main" backup-halfway backup
x "$main" sh -c 'rm /var/lib/qdrant/snapshots && mv /var/lib/qdrant/snapshots.e2e /var/lib/qdrant/snapshots'
expect_code "backup that fails halfway" 1
has "backup that fails halfway" 'ERROR backup failed at "qdrant: qdrant.snapshot"'
has "backup that fails halfway" "ERROR backup incomplete: "
i1="$(backups "$main" | tail -1)"
[ "$(manifest_status "$main" "$i1")" = incomplete ] || fail "no incomplete manifest"
ctl "$main" status-incomplete status
expect_code "status with an incomplete newest backup" 1
has "status with an incomplete newest backup" "FAIL newest backup              $i1 is incomplete"

# --- 7. retention ----------------------------------------------------------------------------------
phase "7. keep 2: the oldest complete and the incomplete backup go; foreign entries stay"
x "$main" sh -c "mkdir $DIR/operator-notes && echo x >$DIR/20990101T000000Z_note.txt"
use_config "$main" config-keep2.yaml
sleep 1
ctl "$main" backup3 backup
expect_code "backup with keep 2" 0
has "backup with keep 2" "pruned $b1 (more than backup.keep 2)"
has "backup with keep 2" "pruned $i1 (incomplete)"
b3="$(backups "$main" | grep -v note | tail -1)"
[ "$(backups "$main" | grep -v note | paste -sd' ' -)" = "$b2 $b3" ] ||
  fail "after pruning: $(backups "$main" | paste -sd' ' -)"
x "$main" test -d "$DIR/operator-notes" && x "$main" test -f "$DIR/20990101T000000Z_note.txt" ||
  fail "pruning removed a foreign entry"
use_config "$main" config.yaml

# --- 8. restore -------------------------------------------------------------------------------------
phase "8. data changed; restore --dry-run, restore without --yes, restore --yes"
keysum="$(x "$main" e2e-data keysum)"
x "$main" e2e-data change
x "$main" e2e-data check >/dev/null 2>&1 && fail "the data did not change"
before="$(host_state "$main")"
ctl "$main" restore-dry restore "$b2" --dry-run
expect_code "restore dry run" 0
has "restore dry run" "dry run: nothing changed"
ctl "$main" restore-noyes restore "$b2"
expect_code "restore without --yes" 2
[ "$(host_state "$main")" = "$before" ] || fail "a restore that should not run changed the host"

watch_ps "$main"
ctl "$main" restore restore "$b2" --yes
stop_ps "$main"
grep -E '^(run|ERROR|kept|restore|NOTE|FAIL|all checks)' <<<"$out" | cut -c1-140
expect_code "restore" 0
has "restore" "restore complete from $b2"
has "restore" "all checks passed"
x "$main" e2e-data check || fail "the restored data is not all there"
[ "$(x "$main" e2e-data keysum)" = "$keysum" ] || fail "the encryption key changed"
pre="$(x "$main" e2e-data dbs | grep '^n8n_pre_restore_' || true)"
[ -n "$pre" ] || fail "no n8n_pre_restore_ database"
x "$main" sh -c 'ls -d /etc/n8n.pre-restore-* /var/lib/n8n.pre-restore-* /var/lib/qdrant/storage.pre-restore-*' >/dev/null ||
  fail "a folder was not kept aside"
x "$main" sh -c '! systemctl list-units --all --plain --no-legend | grep -q n8nctl-qdrant-restore' ||
  fail "the transient qdrant unit is left"
left="$(x "$main" find /var/lib/qdrant/snapshots -type f)"
[ -z "$left" ] || fail "a file is left in /var/lib/qdrant/snapshots: $left"
echo "  ok   data back, key unchanged; kept $pre and the folders aside"
ctl "$main" install-after-restore install --yes
has "install after restore" "install: 0 steps applied"
echo "  ok   install afterwards applies nothing"

# --- 9. --db-only --------------------------------------------------------------------------------------
phase "9. restore --db-only changes only the database"
sleep 1
x "$main" sh -c 'echo later >/var/lib/n8n/e2e-later && chown n8n:n8n /var/lib/n8n/e2e-later'
qstart="$(x "$main" systemctl show -P ActiveEnterTimestamp qdrant)"
x "$main" e2e-data change 2>/dev/null || true
ctl "$main" restore-dbonly restore "$b2" --db-only --yes
expect_code "restore --db-only" 0
[ "$(x "$main" e2e-data rows)" = 3 ] || fail "--db-only did not bring the rows back"
x "$main" test -f /var/lib/n8n/e2e-later || fail "--db-only changed /var/lib/n8n"
x "$main" test ! -f /var/lib/n8n/e2e-marker || fail "--db-only restored /var/lib/n8n"
[ "$(x "$main" systemctl show -P ActiveEnterTimestamp qdrant)" = "$qstart" ] ||
  fail "--db-only restarted qdrant"
echo "  ok   rows back; /var/lib/n8n and qdrant untouched"

# --- 10. refusals ---------------------------------------------------------------------------------------
phase "10. refusals change nothing"
copy() { x "$main" sh -c "cp -a $DIR/$b2 $DIR/$1"; }
refused() {
  local label=$1 name=$2 want=$3
  before="$(host_state "$main")"
  ctl "$main" "$label" restore "$name" --yes
  expect_code "$label" 1
  has "$label" "$want"
  has "$label" "ERROR restore stopped before changing anything"
  [ "$(host_state "$main")" = "$before" ] || fail "$label: the refused restore changed the host"
  echo "  ok   $label"
}
copy 20200101T000001Z_2.49.9
x "$main" sed -i 's/"status": "complete"/"status": "incomplete"/' "$DIR/20200101T000001Z_2.49.9/manifest.json"
refused incomplete 20200101T000001Z_2.49.9 "is incomplete"
copy 20200101T000002Z_2.49.9
x "$main" sh -c "printf X | dd of=$DIR/20200101T000002Z_2.49.9/db.dump bs=1 seek=100 conv=notrunc status=none"
refused changed-byte 20200101T000002Z_2.49.9 "db.dump does not match its sha256 in the manifest"
copy 20200101T000003Z_2.49.9
x "$main" sed -i 's/"database": "n8n"/"database": "other"/' "$DIR/20200101T000003Z_2.49.9/manifest.json"
refused other-database 20200101T000003Z_2.49.9 "holds the database other, the config says n8n"
copy 20200101T000004Z_2.49.9
x "$main" sed -i 's/"n8nVersion": "[0-9.]*"/"n8nVersion": "99.0.0"/' "$DIR/20200101T000004Z_2.49.9/manifest.json"
refused newer-n8n 20200101T000004Z_2.49.9 "is of n8n 99.0.0, newer than the installed"
refused unknown 20200101T000009Z_2.49.9 "is not a backup in $DIR"
refused path ../../etc "is not a backup in $DIR"

# --- 11. a failed pg_restore ---------------------------------------------------------------------------
phase "11. a damaged dump with a matching checksum: pg_restore fails, the database stays"
copy 20200101T000005Z_2.49.9
x "$main" sh -c "
  set -e
  cd $DIR/20200101T000005Z_2.49.9
  old=\$(sha256sum db.dump | cut -d' ' -f1)
  size=\$(stat -c %s db.dump)
  dd if=/dev/urandom of=db.dump bs=1 seek=\$((size / 2)) count=64 conv=notrunc status=none
  new=\$(sha256sum db.dump | cut -d' ' -f1)
  sed -i \"s/\$old/\$new/\" manifest.json
"
dbs="$(x "$main" e2e-data dbs)"
ctl "$main" restore-damaged restore 20200101T000005Z_2.49.9 --db-only --yes
expect_code "restore of a damaged dump" 1
has "restore of a damaged dump" "the database n8n is as it was"
has "restore of a damaged dump" "ERROR nothing was changed; n8n was started again"
[ "$(x "$main" e2e-data dbs)" = "$dbs" ] || fail "the databases changed"
[ "$(x "$main" e2e-data rows)" = 3 ] || fail "the live database lost its rows"
x "$main" systemctl is-active --quiet n8n || fail "n8n is not running"
echo "  ok   same databases, rows kept, n8n running"

# --- 12. a rebuilt host -----------------------------------------------------------------------------
phase "12. a freshly installed second host restores the first host's backup"
other="$tag-other"
boot other
ctl "$other" other-install install --yes
grep -E '^FAIL' <<<"$out" | grep -v 'newest backup' && fail "second install: a check failed"
docker cp -q "$main:$DIR/$b2" "$work/$b2"
docker cp -q "$work/$b2" "$other:$DIR/$b2"
x "$other" sh -c "chown -R root:root $DIR/$b2 && chmod 700 $DIR/$b2 && chmod 600 $DIR/$b2/*"
[ "$(x "$other" e2e-data keysum)" != "$keysum" ] || fail "the second host has the same key already"
ctl "$other" other-restore restore "$b2" --yes
grep -E '^(run|ERROR|restore|FAIL|all checks)' <<<"$out" | cut -c1-140
expect_code "restore on the second host" 0
x "$other" e2e-data check || fail "the second host lacks the restored data"
[ "$(x "$other" e2e-data keysum)" = "$keysum" ] || fail "the second host has another key"
echo "  ok   the second host runs n8n with the first host's key, database password and data"
docker rm -f "$other" >/dev/null

# --- 12a. the room a restore takes ------------------------------------------------------------------
phase "12a. 400 MB of executions: a third host restores them within the room that restore asks for"
x "$main" e2e-data bulk 4000 || fail "could not fill execution_data"
ctl "$main" bulk-backup backup
expect_code "backup of the large database" 0
grep -q '^WARN a restore of' <<<"$out" && fail "the backup warns of a restore that has room"
bulk="$(sed -n 's/^backup complete: \(.*\), [0-9]* MB$/\1/p' <<<"$out")"
[ -n "$bulk" ] || fail "the backup did not say its name"
db_kb=$(($(x "$main" sed -n 's/^  "databaseBytes": \([0-9]*\),$/\1/p' "$DIR/$bulk/manifest.json") / 1024))
dump_kb=$(($(x "$main" stat -c %s "$DIR/$bulk/db.dump") / 1024))
[ "$db_kb" -gt 400000 ] || fail "databaseBytes is $db_kb kB; the database should be over 400 MB"
[ "$dump_kb" -lt "$db_kb" ] || fail "the dump ($dump_kb kB) is not smaller than the database ($db_kb kB)"
third="$tag-third"
boot third
ctl "$third" third-install install --yes
grep -E '^FAIL' <<<"$out" | grep -v 'newest backup' && fail "third install: a check failed"
docker cp -q "$main:$DIR/$bulk" "$work/$bulk"
docker cp -q "$work/$bulk" "$third:$DIR/$bulk"
x "$third" sh -c "chown -R root:root $DIR/$bulk && chmod 700 $DIR/$bulk && chmod 600 $DIR/$bulk/*"
wal_kb="$(x "$third" runuser -u postgres -- psql -X -q -A -t -c "SELECT pg_size_bytes(current_setting('max_wal_size')) / 1024")"
pg_before="$(x "$third" sh -c 'du -sk /var/lib/postgresql | cut -f1')"
x "$third" sh -c 'echo $$ >/run/e2e-peak.pid; exec e2e-data pg-peak /run/e2e-peak' &
ctl "$third" third-restore restore "$bulk" --yes
x "$third" sh -c 'sleep 1; kill "$(cat /run/e2e-peak.pid)"' || true
wait || true
expect_code "restore of the large database" 0
[ "$(x "$third" e2e-data sql 'SELECT count(*) FROM execution_data')" = 4000 ] || fail "the executions are not all back"
grown=$(($(x "$third" cat /run/e2e-peak) - pg_before))
# What restore asks for in /var/lib/postgresql, before its 256 MB of spare.
asked=$((db_kb + (db_kb < wal_kb ? db_kb : wal_kb)))
echo "  database $((db_kb / 1024)) MB, db.dump $((dump_kb / 1024)) MB, max_wal_size $((wal_kb / 1024)) MB"
echo "  /var/lib/postgresql grew by $((grown / 1024)) MB at most; restore asks for $((asked / 1024)) MB and 256 MB spare"
[ "$grown" -gt "$db_kb" ] || fail "the restore took less room than the database: the measurement is wrong"
[ "$grown" -le $((asked + 262144)) ] || fail "the restore took more room than restore asks for"
echo "  ok   the restore fits in what restore asks for"
docker rm -f "$third" >/dev/null
x "$main" e2e-data sql "DELETE FROM workflow_entity WHERE id = 'e2e-bulk'" >/dev/null || fail "could not remove the executions"

# --- 12b. snapshot, install --from ------------------------------------------------------------------
phase "12b. snapshot on the first host; a bare fourth host installs from the file"
st="$(stamps "$main")"
before="$(x "$main" sh -c "ls -la $DIR; ls /var/backups")"
ctl "$main" snapshot-dry snapshot --dry-run
expect_code "snapshot dry run" 0
has "snapshot dry run" "dry run: no snapshot written"
[ "$(x "$main" sh -c "ls -la $DIR; ls /var/backups")" = "$before" ] || fail "the snapshot dry run wrote something"
ctl "$main" snapshot snapshot
expect_code "snapshot" 0
grep -E '^(snapshot|backup (holds|complete)|  )' <<<"$out" | cut -c1-160
snap="$(sed -n 's/^snapshot complete: \(.*\), [0-9]* MB$/\1/p' <<<"$out")"
[ -n "$snap" ] || fail "the snapshot did not say its file"
sname="$(sed -n 's/^backup complete: \(.*\), [0-9]* MB$/\1/p' <<<"$out")"
[ "$(stamps "$main")" = "$st" ] || fail "the snapshot restarted a service"
[ "$(x "$main" stat -c '%U:%G %a' "$snap")" = 'root:root 600' ] || fail "the snapshot file is not root:root 600"
[ "$(x "$main" stat -c '%U:%G %a' "$(dirname "$snap")")" = 'root:root 700' ] || fail "the snapshot folder is not root:root 700"
[ "$(x "$main" sh -c "ls -A $(dirname "$snap")")" = "$(basename "$snap")" ] || fail "something else is left beside the snapshot file"
listing="$(x "$main" tar -tf "$snap")"
for e in snapshot.json config.yaml secrets.yaml "$sname/manifest.json" "$sname/db.dump" "$sname/qdrant.snapshot"; do
  grep -qxF "$e" <<<"$listing" || fail "the snapshot file lacks $e"
done
echo "  ok   $(basename "$snap"): root-only, with the backup $sname, the config and the secrets file"

fourth="$tag-fourth"
boot fourth
x "$fourth" rm /etc/n8nctl/config.yaml /etc/n8nctl/secrets.yaml
docker cp -q "$main:$snap" "$work/snapshot.tar"
docker cp -q "$work/snapshot.tar" "$fourth:/root/snapshot.tar"
x "$fourth" chmod 600 /root/snapshot.tar
ctl "$fourth" from-dry install --from /root/snapshot.tar --dry-run
expect_code "install --from dry run" 0
has "install --from dry run" "dry run: nothing changed"
x "$fourth" sh -c '[ -z "$(ls -A /etc/n8nctl)" ] && [ ! -e /etc/n8n ]' || fail "the install --from dry run changed the host"
ctl "$fourth" from-noyes install --from /root/snapshot.tar
expect_code "install --from without --yes" 2
watch_ps "$fourth"
ctl "$fourth" from install --from /root/snapshot.tar --yes
stop_ps "$fourth"
grep -E '^(install --from|snapshot|config:|wrote|unpacked|restore|backup holds|ERROR|FAIL|all checks|      )' <<<"$out" | cut -c1-160
expect_code "install --from" 0
has "install --from" "install --from complete: this host runs n8n with the data of the snapshot /root/snapshot.tar"
has "install --from" "all checks passed"
[ "$(x "$fourth" e2e-data rows)" = 3 ] || fail "the fourth host lacks the rows of the first"
[ "$(x "$fourth" e2e-data keysum)" = "$keysum" ] || fail "the fourth host has another encryption key"
[ "$(x "$fourth" sha256sum </dev/null /etc/n8nctl/config.yaml | cut -d' ' -f1)" = "$(x "$main" sha256sum /etc/n8nctl/config.yaml | cut -d' ' -f1)" ] ||
  fail "the fourth host's config is not the first host's"
[ "$(x "$fourth" stat -c '%U:%G %a' /etc/n8nctl/secrets.yaml)" = 'root:root 600' ] || fail "the secrets file is not root:root 600"
ctl "$fourth" from-status status
expect_code "status on the fourth host" 0
echo "  ok   the fourth host runs n8n with the first host's config, key and data"
docker rm -f "$fourth" >/dev/null

# --- 13. no schedule, no keep -------------------------------------------------------------------------
phase "13. without schedule and keep: no timer, no pruning; put back, the timer is there again"
timer_files() { x "$main" sh -c 'ls /etc/systemd/system | grep n8nctl-backup || true' | paste -sd' ' -; }
use_config "$main" config-by-hand.yaml
ctl "$main" timer-off-dry install --dry-run
expect_code "install dry run without a schedule" 0
has "install dry run without a schedule" "would backup timer off: /etc/systemd/system/n8nctl-backup.timer is there"
has "install dry run without a schedule" "dry run: 1 steps would run"
[ "$(timer_files)" = "n8nctl-backup.service n8nctl-backup.timer" ] || fail "the dry run changed the timer: $(timer_files)"
ctl "$main" timer-off install --yes
expect_code "install without a schedule" 0
has "install without a schedule" "install: 1 steps applied"
[ -z "$(timer_files)" ] || fail "unit files are left: $(timer_files)"
x "$main" sh -c '! systemctl list-timers --all --no-legend | grep -q n8nctl-backup' || fail "systemd still has the timer"
x "$main" sh -c '! find /etc/systemd/system -name "n8nctl-backup*" | grep -q .' || fail "a link of the timer is left"
had="$(backups "$main")"
sleep 1
ctl "$main" backup-by-hand backup
expect_code "backup without keep" 0
grep -qE 'prun|kept' <<<"$out" && fail "a backup without keep speaks of pruning"
b4="$(backups "$main" | grep -v note | tail -1)"
[ "$(backups "$main" | grep -vxF "$b4")" = "$had" ] || fail "a backup without keep deleted one"
ctl "$main" status-by-hand status
expect_code "status without a schedule" 0
has "status without a schedule" "OK   newest backup              $b4, 0 hours old; backup.schedule is not set"
grep -q 'backup timer' <<<"$out" && fail "status without a schedule checks the timer"
echo "  ok   no timer, $b4 made by hand, all $(wc -l <<<"$had") others still there"
use_config "$main" config.yaml
ctl "$main" timer-on install --yes
expect_code "install with the schedule back" 0
has "install with the schedule back" "OK   backup timer               enabled"
x "$main" systemctl is-active --quiet n8nctl-backup.timer || fail "the timer does not run"
ctl "$main" timer-on-dry install --dry-run
has "install dry run with the schedule back" "dry run: 0 steps would run"
echo "  ok   the timer is back"

# --- 14. secrets ------------------------------------------------------------------------------------
phase "14. no secret in any log, journal, output or ps line"
x "$main" /usr/local/sbin/e2e-inspect secrets || fail "secret checks failed (see above)"

phase "e2e:ctl:backup passed on Ubuntu $ubuntu ($arch)"

#!/usr/bin/env bash
# What the adopt e2e looks at INSIDE the container, as root, on the host installed by hand.
#   e2e-host untouched   what adopt must leave alone, as a text to compare before and after:
#                        the units of qdrant, nginx and Postgres, the files of qdrant and nginx,
#                        qdrant's point, nginx's answer, and the other database with its role
#   e2e-host n8n         the files of the hand-installed n8n and the process that runs it:
#                        changes when anything touches them
#   e2e-host secrets     no secret in any output, log, journal or ps line, nor in n8c ctl's config,
#                        state or record of an adoption (secrets.yaml is where one belongs)
set -uo pipefail

marker() { sed -n "s/^$1=//p" /root/e2e/markers; }
pg() { runuser -u postgres -- psql -X -q -A -t -v ON_ERROR_STOP=1 "$@"; }

case "${1:-}" in
  untouched)
    for u in vector-db nginx postgresql postgresql@16-main; do
      echo "unit $u $(systemctl is-enabled "$u" 2>&1) $(systemctl is-active "$u" 2>&1)"
    done
    # Neither may be restarted. Postgres is left out: install may have to restart it.
    for u in vector-db nginx; do
      echo "start $u $(systemctl show -P MainPID "$u") $(systemctl show -P ActiveEnterTimestamp "$u")"
    done
    # qdrant's storage is not summed: qdrant writes there on its own. Its point is asked for.
    paths="/opt/vector-db /etc/vector-db /etc/nginx /etc/systemd/system/vector-db.service"
    # shellcheck disable=SC2086
    find $paths -printf 'file %p %y %m %u:%g %l\n' | sort
    # shellcheck disable=SC2086
    find $paths -type f -exec sha256sum {} + | sort -k2
    echo "qdrant point $(curl -s --max-time 10 http://127.0.0.1:6333/collections/hand/points/1 |
      sed -n 's/.*"result":\(.*\),"status".*/\1/p')"
    echo "nginx healthz $(curl -sk --max-time 10 -o /dev/null -w '%{http_code}' \
      --resolve n8n.example.test:443:127.0.0.1 https://n8n.example.test/healthz)"
    echo "database $(pg -c "SELECT datname, pg_get_userbyid(datdba), datacl FROM pg_database
      WHERE datname = 'other_app'")"
    echo "role $(pg -c "SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin,
      md5(rolpassword) FROM pg_authid WHERE rolname = 'other_app_owner'")"
    echo "table $(pg -d other_app -c "SELECT tablename, tableowner FROM pg_tables
      WHERE schemaname = 'public'")"
    echo "rows $(PGPASSWORD="$(marker otherPassword)" psql -X -q -A -t -h 127.0.0.1 \
      -U other_app_owner -d other_app -c 'SELECT id, note FROM keep ORDER BY id' 2>&1)"
    ;;

  n8n)
    sha256sum /etc/systemd/system/n8n.service /etc/default/n8n /home/n8n/.n8n/config
    stat -c '%n %U:%G %a' /home/n8n /home/n8n/.n8n /home/n8n/.n8n/config /etc/default/n8n
    getent passwd n8n
    echo "$(systemctl is-enabled n8n) $(systemctl is-active n8n) $(systemctl show -P MainPID n8n)"
    ;;

  secrets)
    problems=0
    journalctl -o cat --no-pager >/root/e2e/journal.txt
    # What n8n made itself: its encryption key, and the API key of the seed.
    key="$(sed -n 's/.*"encryptionKey": *"\([^"]*\)".*/\1/p' /home/n8n/.n8n/config)"
    api="$(sed -n 's/.*"apiKey":"\([^"]*\)".*/\1/p' /root/e2e/facts.json)"
    paths=""
    for p in /root/captured /root/discovered.yaml /var/log/n8nctl /var/log/postgresql \
      /var/log/nginx /root/e2e/journal.txt /etc/n8nctl/config.yaml /var/lib/n8nctl \
      /var/backups/n8n/adopt-*/adopt.json; do
      [ -e "$p" ] && paths="$paths $p"
    done
    for name in dbPassword otherPassword ownerPassword credentialValue token encryptionKey apiKey; do
      case "$name" in
        encryptionKey) v="$key" ;;
        apiKey) v="$api" ;;
        *) v="$(marker "$name")" ;;
      esac
      if [ "${#v}" -lt 8 ]; then
        echo "  FAIL could not read the secret '$name'" >&2
        problems=1
        continue
      fi
      # shellcheck disable=SC2086
      hits="$(grep -rlF -f <(printf '%s\n' "$v") $paths)"
      if [ -z "$hits" ]; then
        echo "  ok   secret '$name' in no output, log, journal, ps line or record"
      else
        echo "  FAIL secret '$name' found in: $(echo "$hits" | paste -sd' ' -)" >&2
        problems=1
      fi
    done
    [ -s /root/captured/ps.log ] || {
      echo "  FAIL no ps samples were taken" >&2
      problems=1
    }
    exit "$problems"
    ;;

  *)
    echo "usage: e2e-host untouched|n8n|secrets" >&2
    exit 2
    ;;
esac

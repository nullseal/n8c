#!/usr/bin/env bash
# Test data for the backup e2e, run INSIDE the container as root. Secrets are read into
# variables here and never printed.
#   e2e-data seed       a marker table (as the n8n role), a file in /var/lib/n8n, a qdrant
#                       collection with two points and an alias
#   e2e-data change     drop all three
#   e2e-data rows       the number of marker rows, or "none"
#   e2e-data check      the seeded data is all there; exit 1 otherwise
#   e2e-data keysum     sha256 of the n8n encryption key
#   e2e-data dbs        the database names, one per line
#   e2e-data bulk N     N executions of about 100 kB of random text each in n8n's execution_data
#   e2e-data pg-peak F  until killed: the highest size of /var/lib/postgresql seen, in kB, in the file F
#   e2e-data sql Q      runs the query Q as the n8n role in the n8n database; prints the rows
set -uo pipefail

pg() {
  PGPASSWORD="$(sed -n 's/^DB_POSTGRESDB_PASSWORD=//p' /etc/n8n/n8n.env)" \
    psql -X -q -A -t -v ON_ERROR_STOP=1 -h 127.0.0.1 -U n8n_user -d n8n -c "$1"
}
q() {
  local key
  key="$(tr -d '\n' </etc/qdrant/api-key)"
  # Not on the command line: the suites look for the key in ps.
  curl -sS --max-time 20 -H @<(printf 'api-key: %s\n' "$key") -H 'content-type: application/json' \
    -X "$1" "http://127.0.0.1:6333$2" ${3:+-d "$3"}
}
problems=0
bad() {
  echo "  FAIL $*" >&2
  problems=$((problems + 1))
}
ok() { echo "  ok   $*"; }

case "${1:-}" in
  seed)
    pg "CREATE TABLE e2e_marker (v text); INSERT INTO e2e_marker VALUES ('a'), ('b'), ('c')"
    printf 'seeded\n' >/var/lib/n8n/e2e-marker && chown n8n:n8n /var/lib/n8n/e2e-marker
    q PUT /collections/e2e '{"vectors":{"size":4,"distance":"Dot"}}' >/dev/null
    q PUT '/collections/e2e/points?wait=true' \
      '{"points":[{"id":1,"vector":[0.1,0.2,0.3,0.4],"payload":{"k":"one"}},{"id":2,"vector":[0.4,0.3,0.2,0.1]}]}' >/dev/null
    q POST /collections/aliases \
      '{"actions":[{"create_alias":{"collection_name":"e2e","alias_name":"e2e_alias"}}]}' >/dev/null
    "$0" check >/dev/null || exit 1
    ;;
  change)
    pg "DROP TABLE e2e_marker"
    rm /var/lib/n8n/e2e-marker
    q DELETE /collections/e2e >/dev/null
    ;;
  rows)
    pg "SELECT count(*) FROM e2e_marker" 2>/dev/null || echo none
    ;;
  check)
    rows="$("$0" rows)"
    [ "$rows" = 3 ] && ok "3 marker rows in the n8n database" || bad "marker rows: $rows"
    [ "$(cat /var/lib/n8n/e2e-marker 2>/dev/null)" = seeded ] &&
      [ "$(stat -c %U:%G /var/lib/n8n/e2e-marker)" = n8n:n8n ] &&
      ok "/var/lib/n8n/e2e-marker, n8n:n8n" || bad "/var/lib/n8n/e2e-marker is missing or not n8n's"
    count="$(q POST /collections/e2e/points/count '{"exact":true}' | sed -n 's/.*"count":\([0-9]*\).*/\1/p')"
    [ "$count" = 2 ] && ok "qdrant collection e2e has 2 points" || bad "qdrant e2e points: '$count'"
    q GET /aliases | grep -q '"alias_name":"e2e_alias","collection_name":"e2e"' &&
      ok "qdrant alias e2e_alias" || bad "qdrant alias e2e_alias is missing"
    q GET /collections/e2e/points/1 | grep -q '"k":"one"' && ok "qdrant payload of point 1" ||
      bad "qdrant point 1 has lost its payload"
    [ "$problems" -eq 0 ]
    ;;
  bulk)
    pg "INSERT INTO workflow_entity (id, name, active, nodes, connections, \"versionId\")
        VALUES ('e2e-bulk', 'e2e bulk', false, '[]', '{}', '00000000-0000-4000-8000-000000000000')" || exit 1
    pg "WITH e AS (
          INSERT INTO execution_entity (finished, mode, status, \"workflowId\")
          SELECT true, 'manual', 'success', 'e2e-bulk' FROM generate_series(1, ${2:?}) RETURNING id
        )
        INSERT INTO execution_data (\"executionId\", \"workflowData\", data)
        SELECT id, '{}', (SELECT string_agg(md5(random()::text || id::text || g::text), '')
                          FROM generate_series(1, 3200) g) FROM e" || exit 1
    ;;
  pg-peak)
    peak=0
    while :; do
      kb="$(du -sk /var/lib/postgresql 2>/dev/null | cut -f1)"
      if [ "${kb:-0}" -gt "$peak" ]; then
        peak=$kb
        echo "$peak" >"${2:?}"
      fi
      sleep 0.1
    done
    ;;
  keysum)
    sha256sum /etc/n8n/encryption-key | cut -d' ' -f1
    ;;
  dbs)
    runuser -u postgres -- psql -X -q -A -t -c "SELECT datname FROM pg_database ORDER BY 1"
    ;;
  sql)
    pg "$2"
    ;;
  *)
    echo "usage: e2e-data seed|change|rows|check|keysum|dbs|sql QUERY" >&2
    exit 2
    ;;
esac

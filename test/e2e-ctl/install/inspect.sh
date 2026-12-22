#!/usr/bin/env bash
# Checks the install e2e runs INSIDE the container, as root, so that secret values never leave
# it: they are read into variables and compared by hash or searched for, never printed.
#   e2e-inspect snapshot          text that changes when install changes anything
#   e2e-inspect recorded          components in the state file of n8c ctl, sorted
#   e2e-inspect stamps            start time and PIDs of the services (restart detection)
#   e2e-inspect watch-ps          append every process command line to /root/captured/ps.log
#   e2e-inspect behaviour SHA256  real behaviour; SHA256 is the hash of the dummy SMTP password
#   e2e-inspect secrets           secret files, owners and modes; no secret in any output
#   e2e-inspect webui VERSION     the qdrant Web UI: served, key still needed, files root's
set -uo pipefail

problems=0
bad() {
  echo "  FAIL $*" >&2
  problems=$((problems + 1))
}
ok() { echo "  ok   $*"; }

sha() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }

# The value of one variable in the environment of a process; never printed by the caller.
proc_env() { tr '\0' '\n' <"/proc/$1/environ" | sed -n "s/^$2=//p"; }

case "${1:-}" in
  snapshot)
    dpkg-query -W -f '${Package} ${Version}\n' | sort | sha256sum
    # Not the run log or the lock file: a refused real run keeps its log, as it should.
    for p in /var/lib/n8nctl /etc/n8n /etc/qdrant /var/lib/n8n \
      /var/lib/qdrant /usr/local/bin/qdrant /usr/bin/node /usr/bin/n8n /var/backups/n8n \
      /etc/apt/sources.list.d/nodesource.list /etc/apt/keyrings/nodesource.asc \
      /etc/systemd/system/n8n.service /etc/systemd/system/qdrant.service \
      /etc/systemd/system/n8nctl-backup.timer /swapfile; do
      [ -e "$p" ] && echo "exists $p"
    done
    getent passwd n8n qdrant
    find /etc /opt /usr/local /var/lib/n8nctl /var/backups -xdev -printf '%p %T@ %m %u:%g\n' \
      2>/dev/null | sort | sha256sum
    systemctl list-unit-files --no-legend --no-pager | sort | sha256sum
    exit 0
    ;;

  recorded)
    [ -f /var/lib/n8nctl/state.json ] || exit 0
    # Folders n8c ctl created are listed under "folders" by path; only components count here.
    grep -oE '"[A-Za-z0-9]+": \{' /var/lib/n8nctl/state.json | tr -d '":{ ' |
      grep -vxE 'components|folders' |
      sort | paste -sd' ' -
    exit 0
    ;;

  stamps)
    for u in n8n qdrant nginx "$(systemctl list-units --plain --no-legend 'postgresql@*' | awk '{ print $1 }')"; do
      echo "$u $(systemctl show -P ActiveEnterTimestamp "$u") $(systemctl show -P MainPID "$u")"
    done
    # A reload keeps nginx's master but replaces its workers.
    echo "nginx workers $(pgrep -P "$(systemctl show -P MainPID nginx)" | sort | paste -sd' ' -)"
    exit 0
    ;;

  watch-ps)
    while :; do
      ps -eo args >>/root/captured/ps.log
      sleep 0.3
    done
    ;;

  behaviour)
    smtp_sha=$2
    # n8n through nginx: the editor page (or a redirect to its setup) over https.
    code="$(curl -sk -o /root/captured/index.html -w '%{http_code}' https://localhost/)"
    if [ "$code" = 200 ] && grep -qi '<title>n8n' /root/captured/index.html; then
      ok "https://localhost/ -> 200, n8n editor page"
    elif [ "$code" = 302 ] || [ "$code" = 301 ]; then
      ok "https://localhost/ -> $code (n8n redirect)"
    else
      bad "https://localhost/ answered $code"
    fi
    loc="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' http://localhost/some/path)"
    [ "$loc" = "301 https://n8n.example.test/some/path" ] && ok "http redirects to https" ||
      bad "http://localhost/ answered '$loc'"
    code="$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/healthz)"
    [ "$code" = 200 ] && ok "https://localhost/healthz -> 200 through nginx" || bad "healthz $code"
    hsts="$(curl -sk -D - -o /dev/null https://localhost/ | grep -i '^strict-transport-security' || true)"
    [ -n "$hsts" ] && ok "HSTS header present" || bad "no HSTS header"

    # Listeners: only nginx (80, 443) may listen beyond the loopback.
    echo "  listeners:"
    ss -Htlnp | awk '{ print "    " $4, $6 }'
    exposed="$(ss -Htln | awk '{ print $4 }' | grep -vE '^(127\.|\[::1\]|\[::ffff:127\.)' |
      grep -vE ':(80|443)$' || true)"
    [ -z "$exposed" ] && ok "every port but 80 and 443 listens on the loopback only" ||
      bad "listening beyond the loopback: $exposed"
    for port in 5678 6333 6334 5432; do
      ss -Htln | awk '{ print $4 }' | grep -qE "^127\.0\.0\.1:$port$" && ok "127.0.0.1:$port" ||
        bad "nothing on 127.0.0.1:$port"
    done

    # qdrant enforces the API key.
    code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:6333/collections)"
    [ "$code" = 401 ] && ok "qdrant refuses a request without the key (401)" ||
      bad "qdrant without key answered $code"
    key="$(cat /etc/qdrant/api-key)"
    code="$(curl -s -o /dev/null -w '%{http_code}' -H @- http://127.0.0.1:6333/collections \
      <<<"api-key: $key")"
    [ "$code" = 200 ] && ok "qdrant accepts the key from /etc/qdrant/api-key" ||
      bad "qdrant with key answered $code"

    # n8n ran its migrations into our database.
    tables="$(runuser -u postgres -- psql -X -At -d n8n -c \
      "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")"
    migrations="$(runuser -u postgres -- psql -X -At -d n8n -c 'SELECT count(*) FROM public.migrations' 2>&1)"
    owner="$(runuser -u postgres -- psql -X -At -d n8n -c \
      "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'public'")"
    [ "${tables:-0}" -gt 20 ] && ok "$tables tables in n8n's database, $migrations migrations" ||
      bad "only '${tables}' tables in n8n's database"
    [ "$owner" = n8n_user ] && ok "the tables belong to n8n_user" || bad "table owners: $owner"

    # What n8n says about its configuration.
    # Migration names contain words like "Invalid"; only n8n's own messages count.
    journal="$(journalctl -u n8n -o cat --no-pager | grep -vE '^(Starting|Finished) migration ')"
    echo "  n8n journal (warnings, errors, deprecations):"
    grep -iE -A6 'deprecat|warn|error|invalid|not supported|unknown' <<<"$journal" |
      sed 's/^/    /' | head -40
    # n8n lists deprecations as " - VARIABLE -> advice". Some concern defaults n8n will change
    # (they appear whatever we set); a deprecation of a variable n8c ctl sets is a failure.
    ours=""
    for v in $(sed -nE 's/^ - ([A-Z0-9_]+) -> .*/\1/p' <<<"$journal" | sort -u); do
      grep -q "^$v=" /etc/n8n/n8n.env && ours="$ours $v"
    done
    [ -z "$ours" ] && ok "n8n reports no deprecation for a variable n8c ctl sets" ||
      bad "n8n reports these variables n8c ctl sets as deprecated:$ours"
    # Nor any other message that names one of them (an unknown or ignored setting).
    named=""
    for v in $(sed -nE 's/^([A-Z0-9_]+)=.*/\1/p' /etc/n8n/n8n.env); do
      grep -qw -- "$v" <<<"$journal" && named="$named $v"
    done
    [ -z "$named" ] && ok "n8n's journal names no variable n8c ctl sets" ||
      bad "n8n's journal names these variables n8c ctl sets:$named"
    if grep -qiE 'invalid (config|value|environment)|not a valid|failed to (parse|load) config' <<<"$journal"; then
      bad "n8n reports a configuration error"
    else
      ok "no configuration error in n8n's journal"
    fi
    left="$(du -sm /root/.npm 2>/dev/null | cut -f1)"
    [ "${left:-0}" -lt 50 ] && ! ls -d /var/tmp/n8nctl-npm.* >/dev/null 2>&1 &&
      ok "no npm download cache left behind (/root/.npm ${left:-0} MB)" ||
      bad "npm cache left behind: /root/.npm ${left:-0} MB, $(ls -d /var/tmp/n8nctl-npm.* 2>/dev/null)"
    npm_prefix="$(HOME=/root npm prefix -g)"
    [ "$npm_prefix" = /usr ] && ok "npm prefix -g is /usr" || bad "npm prefix -g is $npm_prefix"

    # The n8n process received exactly the values n8c ctl means it to.
    pid="$(systemctl show -P MainPID n8n)"
    [ "$(sha "$(proc_env "$pid" N8N_SMTP_PASS)")" = "$smtp_sha" ] &&
      ok "n8n's N8N_SMTP_PASS is exactly the operator's password (hash compared)" ||
      bad "n8n's N8N_SMTP_PASS differs from the operator's password"
    [ "$(sha "$(proc_env "$pid" N8N_ENCRYPTION_KEY)")" = "$(sha "$(tr -d '\n' </etc/n8n/encryption-key)")" ] &&
      ok "n8n's N8N_ENCRYPTION_KEY is the key file's content" || bad "N8N_ENCRYPTION_KEY differs"
    for v in N8N_SMTP_HOST N8N_SMTP_USER N8N_SMTP_SENDER N8N_SMTP_PORT N8N_SMTP_SSL N8N_LISTEN_ADDRESS \
      N8N_HOST N8N_PROXY_HOPS N8N_WEBHOOK_URL N8N_EDITOR_BASE_URL; do
      echo "    $v=$(proc_env "$pid" "$v")"
    done
    # n8n wrote its own config with the same key (it compares them at start).
    cfg_key="$(sed -n 's/.*"encryptionKey": *"\([^"]*\)".*/\1/p' /var/lib/n8n/.n8n/config 2>/dev/null)"
    [ -z "$cfg_key" ] || [ "$(sha "$cfg_key")" = "$(sha "$(tr -d '\n' </etc/n8n/encryption-key)")" ] &&
      ok "n8n's settings file holds the same encryption key" || bad "settings file key differs"
    ;;

  secrets)
    mode() {
      local got
      got="$(stat -c '%U:%G %a' "$1" 2>/dev/null || echo missing)"
      [ "$got" = "$2" ] && ok "$1 $got" || bad "$1 is $got, want $2"
    }
    mode /etc/n8n "root:n8n 750"
    mode /etc/n8n/encryption-key "root:root 600"
    mode /etc/n8n/n8n.env "root:root 600"
    mode /var/lib/n8n "n8n:n8n 750"
    mode /etc/qdrant "root:qdrant 750"
    mode /etc/qdrant/api-key "root:qdrant 640"
    mode /etc/qdrant/qdrant.env "root:root 600"
    mode /etc/n8nctl/secrets.yaml "root:root 600"
    mode /var/lib/n8nctl "root:root 700"
    mode /var/lib/n8nctl/state.json "root:root 600"
    mode /var/log/n8nctl "root:root 700"
    mode /var/backups/n8n "root:root 700"
    for f in /var/log/n8nctl/*; do mode "$f" "root:root 600"; done
    # n8n gets its settings from systemd, in its environment; the user n8n reads neither file.
    for f in /etc/n8n/encryption-key /etc/n8n/n8n.env; do
      runuser -u n8n -- head -c1 "$f" >/dev/null 2>&1 && bad "the user n8n can read $f" ||
        ok "the user n8n cannot read $f"
    done

    db="$(sed -n 's/^DB_POSTGRESDB_PASSWORD=//p' /etc/n8n/n8n.env)"
    key="$(tr -d '\n' </etc/n8n/encryption-key)"
    qkey="$(tr -d '\n' </etc/qdrant/api-key)"
    smtp="$(sed -n "s/^smtpPassword: '\(.*\)'\$/\1/p" /etc/n8nctl/secrets.yaml)"
    journalctl -o cat --no-pager >/root/journal.txt
    for name in db key qkey smtp; do
      v="${!name}"
      [ "${#v}" -ge 8 ] || {
        bad "could not read the secret '$name'"
        continue
      }
      hits="$(grep -rlF -- "$v" /var/log/n8nctl /var/log/postgresql /var/log/nginx /root/captured \
        /root/journal.txt 2>/dev/null)"
      [ -z "$hits" ] && ok "secret '$name' in no log, journal, captured output or ps line" ||
        bad "secret '$name' found in: $(echo "$hits" | paste -sd' ' -)"
    done
    [ -s /root/captured/ps.log ] && ok "ps samples: $(sort -u /root/captured/ps.log | wc -l) distinct command lines" ||
      bad "no ps samples were taken"
    ;;

  webui)
    version=$2
    dir="/usr/local/share/qdrant-web-ui/$version"
    base=http://127.0.0.1:6333
    code="$(curl -s -o /root/captured/dashboard.html -w '%{http_code}' "$base/dashboard/")"
    [ "$code" = 200 ] && grep -q 'Qdrant Web UI' /root/captured/dashboard.html &&
      ok "/dashboard/ -> 200, the Qdrant Web UI page" || bad "/dashboard/ answered $code"
    # Which paths answer without the API key (printed for the guide), and which must not.
    echo "  without the API key:"
    for p in / /healthz /readyz /livez /dashboard /dashboard/ /dashboard/index.html \
      /dashboard/favicon.ico /dashboard/openapi.json /dashboard/.n8nctl-web-ui /dashboard/nope \
      /dashboard/../collections /collections /cluster /telemetry /metrics /aliases; do
      echo "    $p $(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$base$p")"
    done
    for p in /collections /cluster /telemetry /metrics /aliases /dashboard/../collections; do
      code="$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "$base$p")"
      [ "$code" = 401 ] || [ "$code" = 404 ] && ok "$p without the key -> $code" ||
        bad "$p without the key answered $code"
    done
    key="$(cat /etc/qdrant/api-key)"
    code="$(curl -s -o /dev/null -w '%{http_code}' -H @- "$base/collections" <<<"api-key: $key")"
    [ "$code" = 200 ] && ok "/collections with the key -> 200" || bad "/collections with key: $code"

    # qdrant listens on the loopback only.
    for port in 6333 6334; do
      at="$(ss -Htln | awk '{ print $4 }' | grep -E ":$port$" | sort | paste -sd' ' -)"
      [ "$at" = "127.0.0.1:$port" ] && ok "qdrant listens on $at only" ||
        bad "qdrant port $port listens on '$at'"
    done

    # The files: root's, world-readable, not writable by qdrant, no links, the config names them.
    got="$(stat -c '%U:%G %a' "$dir" 2>/dev/null || echo missing)"
    [ "$got" = "root:root 755" ] && ok "$dir $got" || bad "$dir is $got"
    [ "$(stat -c '%U:%G %a' /usr/local/share/qdrant-web-ui)" = "root:root 755" ] &&
      ok "/usr/local/share/qdrant-web-ui root:root 755" || bad "the web ui root has another mode"
    odd="$(find "$dir" \( ! -user root -o ! -group root -o -perm /022 -o ! -perm -444 \
      -o -type l -o ! -type f ! -type d \) -print | head -3)"
    [ -z "$odd" ] && ok "every file is root's, world-readable, writable by root only, no links" ||
      bad "odd entries: $odd"
    runuser -u qdrant -- sh -c "touch '$dir/x'" 2>/dev/null && bad "qdrant can write $dir" ||
      ok "qdrant cannot write $dir"
    [ "$(sed -n 's/^  static_content_dir: //p' /etc/qdrant/config.yaml)" = "$dir" ] &&
      ok "/etc/qdrant/config.yaml names $dir" || bad "static_content_dir is not $dir"
    ls -d /tmp/n8nctl-qdrant-web-ui.* /usr/local/share/qdrant-web-ui/.n8nctl-unpack.* \
      >/dev/null 2>&1 && bad "download or unpack folders left behind" ||
      ok "no download or unpack folder left behind"
    pid="$(systemctl show -P MainPID qdrant)"
    journalctl -u qdrant "_PID=$pid" -o cat --no-pager | grep -q 'Static content folder' &&
      bad "the running qdrant warns about its static content folder" ||
      ok "the running qdrant does not warn about its static content folder"
    ;;

  *)
    echo "usage: e2e-inspect snapshot|recorded|stamps|watch-ps|behaviour SHA|secrets|webui VERSION" >&2
    exit 2
    ;;
esac

[ "$problems" -eq 0 ]

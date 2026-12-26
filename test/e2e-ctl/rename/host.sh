#!/usr/bin/env bash
# Runs INSIDE the containers of the rename e2e, as root. Prints no secret.
#   e2e-rename timers         the backup timers that are active, one per line
#   e2e-rename old            fails when anything but what docs/ctl/install.md says still has the old name
#   e2e-rename new            fails when a path has the new name already (n8c's binary aside)
#   e2e-rename pids           the process IDs of n8n, qdrant, Postgres and nginx's master
#   e2e-rename kill RE N      the N-th command of n8c that matches RE is its last: kill -9 right after it
#   e2e-rename slots A B      from the minute A to B (since 1970) a backup service was started once in each
# Called as sync, systemctl or ln (links in /usr/local/sbin, ahead in PATH) it runs the real program and
# then does what `kill` asked for.
set -uo pipefail

name="$(basename "$0")"
if [ "$name" != e2e-rename ]; then
  "/usr/bin/$name" "$@"
  code=$?
  if [ -e /run/e2e-kill ] && grep -qE -- "$(sed -n 1p /run/e2e-kill)" <<<"$name $*"; then
    n=$(($(cat /run/e2e-kill.n 2>/dev/null || echo 0) + 1))
    echo "$n" >/run/e2e-kill.n
    if [ "$n" = "$(sed -n 2p /run/e2e-kill)" ]; then
      rm -f /run/e2e-kill /run/e2e-kill.n
      pkill -KILL -x n8c
    fi
  fi
  exit "$code"
fi

case "${1:-}" in
  timers)
    for t in n8nctl-backup.timer n8c-backup.timer; do
      /usr/bin/systemctl is-active --quiet "$t" && echo "$t"
    done
    exit 0
    ;;
  old)
    left="$(find / \( -path /proc -o -path /sys -o -path /root \) -prune -o -name '*n8nctl*' -print |
      grep -vE '/pg_hba\.conf\.n8nctl-orig$|/qdrant-web-ui/[0-9.]+/\.n8nctl-web-ui$')"
    # -s: links of systemd that lead nowhere.
    # What a restore set aside is as it was.
    text="$(grep -rIls n8nctl /etc /var/lib/systemd /var/lib/n8c /run/systemd | grep -v "^/etc/n8n\.pre-restore-")"
    [ -z "$left$text" ] || {
      echo "the old name is left: $left $text" >&2
      exit 1
    }
    ;;
  new)
    ls -d /etc/n8c /var/lib/n8c /var/log/n8c /etc/systemd/system/n8c-backup.* 2>/dev/null >&2 && exit 1
    exit 0
    ;;
  pids)
    for u in n8n qdrant nginx "$(/usr/bin/systemctl list-units --plain --no-legend 'postgresql@*' | awk '{ print $1 }')"; do
      echo "$u $(/usr/bin/systemctl show -P MainPID "$u")"
    done
    ;;
  kill)
    printf '%s\n%s\n' "$2" "$3" >/run/e2e-kill
    rm -f /run/e2e-kill.n
    for p in sync systemctl ln; do ln -sf /usr/local/bin/e2e-rename "/usr/local/sbin/$p"; done
    ;;
  slots)
    bad=0
    [ "$2" -lt "$3" ] || exit 1
    # systemd's own id of "a unit is being started", whatever words its version has for it.
    journalctl -o short-unix --no-pager MESSAGE_ID=7d4958e842da4a758f6c1cdc7b36dcc5 \
      UNIT=n8nctl-backup.service UNIT=n8c-backup.service | awk '/^[0-9]/ { print int($1 / 60) }' >/run/e2e-slots
    for ((m = $2; m <= $3; m++)); do
      n="$(grep -cx "$m" /run/e2e-slots)"
      echo "  slot $(date -u -d "@$((m * 60))" +%H:%M): started $n"
      [ "$n" = 1 ] || bad=1
    done
    exit "$bad"
    ;;
  *)
    echo "usage: e2e-rename timers|old|new|pids|kill RE N|slots A B" >&2
    exit 2
    ;;
esac

#!/usr/bin/env bash
# Checks the install e2e runs INSIDE the proxy container of scenario j: an nginx on another host
# that uses the handoff guide's server block and proxies https to n8n on IP:5678 over plain HTTP.
#   e2e-proxy-check IP
# It creates n8n's owner account with a random test password that is never printed.
set -uo pipefail

ip=$1
domain=n8n.example.test
base="https://$domain"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

problems=0
bad() {
  echo "  FAIL $*" >&2
  problems=$((problems + 1))
}
ok() { echo "  ok   $*"; }

# curl through the proxy on this host, with the right name for TLS (SNI) and Host.
pcurl() { curl -sk --http1.1 --resolve "$domain:443:127.0.0.1" --resolve "$domain:80:127.0.0.1" "$@"; }

# 1. n8n itself, straight over the private network, as the proxy talks to it.
code="$(curl -s -o "$tmp/direct.html" -w '%{http_code}' --max-time 10 \
  -H "Host: $domain" -H 'X-Forwarded-Proto: https' "http://$ip:5678/")"
[ "$code" = 200 ] && grep -qi '<title>n8n' "$tmp/direct.html" &&
  ok "http://$ip:5678/ with Host $domain and X-Forwarded-Proto https -> 200, n8n editor page" ||
  bad "http://$ip:5678/ answered $code"

# 2. The editor through the proxy: 200 at once, no redirect (no loop between http and https).
res="$(pcurl -o "$tmp/proxied.html" -w '%{http_code} %{redirect_url}' "$base/")"
[ "$res" = "200 " ] && grep -qi '<title>n8n' "$tmp/proxied.html" &&
  ok "$base/ through the proxy -> 200, n8n editor page, no redirect" ||
  bad "$base/ through the proxy answered '$res'"
code="$(pcurl -o /dev/null -w '%{http_code}' "$base/healthz")"
[ "$code" = 200 ] && ok "$base/healthz -> 200" || bad "$base/healthz answered $code"
res="$(pcurl -o /dev/null -w '%{http_code} %{redirect_url}' "http://$domain/some/path")"
[ "$res" = "301 $base/some/path" ] && ok "http://$domain/ redirects to https" ||
  bad "http://$domain/some/path answered '$res'"
hsts="$(pcurl -D - -o /dev/null "$base/" | grep -i '^strict-transport-security' || true)"
[ -n "$hsts" ] && ok "HSTS header present" || bad "no HSTS header"

# 3. The owner account over https: n8n sets its auth cookie with the Secure flag (it believes the
#    request came over https), and that cookie works on the next request.
pw="E2e$(openssl rand -hex 12)"
printf '{"email":"owner@example.test","firstName":"E2e","lastName":"Owner","password":"%s"}' \
  "$pw" >"$tmp/owner.json"
code="$(pcurl -o "$tmp/setup.json" -D "$tmp/setup.headers" -w '%{http_code}' -c "$tmp/jar" \
  -H 'Content-Type: application/json' -H "Origin: $base" --data-binary "@$tmp/owner.json" \
  "$base/rest/owner/setup")"
rm -f "$tmp/owner.json"
cookie="$(grep -i '^set-cookie: n8n-auth=' "$tmp/setup.headers" || true)"
if [ "$code" = 200 ] && [ -n "$cookie" ]; then
  ok "owner set up over https (200), auth cookie set"
else
  bad "owner setup answered $code: $(head -c 300 "$tmp/setup.json")"
fi
grep -qi '; *secure' <<<"$cookie" && ok "the auth cookie has the Secure flag" ||
  bad "the auth cookie has no Secure flag"
code="$(pcurl -o "$tmp/login.json" -w '%{http_code}' -b "$tmp/jar" "$base/rest/login")"
[ "$code" = 200 ] && grep -q 'owner@example.test' "$tmp/login.json" &&
  ok "the cookie authenticates the next request (GET /rest/login -> 200, the owner)" ||
  bad "GET /rest/login with the cookie answered $code"

# 4. A websocket upgrade of n8n's push connection through the proxy, with the owner's cookie.
#    The accept value is the RFC 6455 answer for this key: the handshake was n8n's own.
code="$(pcurl -o /dev/null -D "$tmp/ws.headers" -w '%{http_code}' --max-time 5 -b "$tmp/jar" \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: $base" \
  "$base/rest/push?pushRef=e2e$(openssl rand -hex 4)")"
accept="$(tr -d '\r' <"$tmp/ws.headers" | sed -n 's/^[Ss]ec-[Ww]eb[Ss]ocket-[Aa]ccept: //p')"
[ "$code" = 101 ] && [ "$accept" = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=' ] &&
  ok "websocket upgrade of /rest/push through the proxy -> 101 with the right Sec-WebSocket-Accept" ||
  bad "websocket upgrade of /rest/push answered $code (accept '$accept')"

[ "$problems" -eq 0 ]

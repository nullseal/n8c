#!/usr/bin/env bash
# Smoke test of `n8c ctl`: the server binary runs on a bare Ubuntu, reports an empty host as
# failing and refuses to install on it.
#
#   npm run e2e:ctl                        Ubuntu 24.04, the machine's own CPU
#   UBUNTU=22.04 npm run e2e:ctl           Ubuntu 22.04
#   ARCH=aarch64 npm run e2e:ctl           the aarch64 binary in an arm64 container; on another
#                                          CPU that needs qemu's binfmt handler for aarch64
set -euo pipefail
cd "$(dirname "$0")/../.."

case "$(uname -m)" in
  arm64 | aarch64) native=aarch64 ;;
  *) native=x86_64 ;;
esac
arch="${ARCH:-$native}"
case "$arch" in
  x86_64) platform=linux/amd64 ;;
  aarch64) platform=linux/arm64 ;;
  *)
    echo "e2e:ctl: ARCH must be x86_64 or aarch64, not '$arch'" >&2
    exit 2
    ;;
esac
ubuntu="${UBUNTU:-24.04}"
want="$(node -p 'require("./package.json").version')"

image="n8c-ctl-e2e:$ubuntu-$arch"
ctx="$(mktemp -d)"
trap 'rm -rf "$ctx"' EXIT
bash test/e2e-ctl/build.sh "$arch" "$ctx/n8c"
cp docs/ctl/example.yaml "$ctx/config.yaml"
cp test/e2e-ctl/Dockerfile "$ctx/Dockerfile"
docker build -q --platform "$platform" --build-arg "UBUNTU=$ubuntu" -t "$image" "$ctx" >/dev/null

fail() {
  echo "e2e:ctl FAILED: $1" >&2
  exit 1
}
run() { docker run --rm --platform "$platform" "$image" "$@"; }

machine="$(run uname -m)"
[ "$machine" = "$arch" ] || fail "the container runs on $machine, not $arch"

version="$(run n8c --version)"
[ "$version" = "$want" ] || fail "n8c --version: expected $want (package.json), got '$version'"
version="$(run n8c ctl --version)"
[ "$version" = "$want" ] || fail "n8c ctl --version: expected $want (package.json), got '$version'"

set +e
output="$(run n8c ctl --help)"
code=$?
set -e
[ "$code" -eq 0 ] || fail "n8c ctl --help should exit 0, got $code"
echo "$output" | grep -q "^n8c ctl $want - " || fail "n8c ctl --help should start with the ctl usage: $output"
echo "$output" | grep -qF 'n8c ctl install [--dry-run]' || fail "n8c ctl --help should list install: $output"
run n8c --help | grep -qE '^ +ctl ' || fail "n8c --help should list ctl"

set +e
report="$(run n8c ctl status --json)"
code=$?
set -e
[ "$code" -eq 1 ] || fail "status on an empty host should exit 1, got $code"
echo "$report" | grep -q '"ok": false' || fail "status report should say ok: false"
echo "$report" | grep -q '"name": "n8n version"' || fail "status report should list the n8n version check"

set +e
run n8c ctl status --config /nope.yaml >/dev/null
code=$?
set -e
[ "$code" -eq 2 ] || fail "a missing config should exit 2, got $code"

set +e
run n8c ctl status --bogus >/dev/null
code=$?
set -e
[ "$code" -eq 2 ] || fail "an unknown option should exit 2, got $code"

# n8c's own options do not go with ctl: exit 2, like ctl's usage errors.
set +e
output="$(run n8c -e prod ctl status 2>&1)"
code=$?
set -e
[ "$code" -eq 2 ] || fail "n8c -e before ctl should exit 2, got $code: $output"
echo "$output" | grep -qF 'n8c ctl takes no n8c option before it' ||
  fail "n8c -e before ctl should say that ctl takes no n8c option: $output"

# The bare container has no certificate files and no SMTP secret, so preflight must refuse
# (exit 1, one line per problem, no stack trace) and the dry run must leave no trace.
set +e
output="$(run sh -c \
  'n8c ctl install --dry-run; code=$?; ls -d /var/log/n8nctl /var/lib/n8nctl /run/n8nctl.lock 2>/dev/null; exit $code' 2>&1)"
code=$?
set -e
[ "$code" -eq 1 ] || fail "install --dry-run on a bare host should fail preflight with exit 1, got $code: $output"
echo "$output" | grep -q '^ERROR preflight: nginx.certificate not found: ' ||
  fail "install --dry-run should name the missing certificate: $output"
echo "$output" | grep -q '^ERROR preflight: n8n.smtp is set but ' ||
  fail "install --dry-run should name the missing SMTP secret: $output"
if echo "$output" | grep -Eq '^\s+at |^error: |^(/var/log/n8nctl|/var/lib/n8nctl|/run/n8nctl\.lock)$'; then
  fail "install --dry-run printed a stack trace, an unexpected error or left files behind: $output"
fi

set +e
output="$(run n8c ctl install 2>&1 </dev/null)"
code=$?
set -e
[ "$code" -eq 2 ] || fail "install without --yes and without a terminal should exit 2, got $code"
echo "$output" | grep -q 'pass --yes' || fail "install without a terminal should say to pass --yes"

# discover on a host with no n8n and without ss (the bare image has no iproute2): a config with
# the n8n version and domain left to fill in, which every command refuses until then.
set +e
output="$(run sh -c \
  'n8c ctl discover --output /tmp/c.yaml && cat /tmp/c.yaml && n8c ctl status --config /tmp/c.yaml; echo "exit $?"' 2>&1)"
set -e
echo "$output" | grep -qxF 'wrote /tmp/c.yaml: 2 values to fill in: n8n.version, n8n.domain' ||
  fail "discover on a bare host should leave the n8n version and domain open: $output"
echo "$output" | grep -qF '`ss` did not run here' || fail "discover should say that ss did not run: $output"
echo "$output" | grep -qxF 'config: n8n.version: still FILL IN; put the value in (the comment above it says what)' ||
  fail "status should refuse a config with FILL IN: $output"
echo "$output" | tail -1 | grep -qxF 'exit 2' || fail "status with FILL IN should exit 2: $output"

echo "e2e:ctl smoke passed on Ubuntu $ubuntu ($arch)"

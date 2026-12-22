#!/usr/bin/env bash
# Builds the n8c server binary for one architecture with `npm run build:server` and copies it to
# OUT. Every e2e suite of `n8c ctl` builds through here. Several suites may run at once and all
# of them build into dist-server/, so one build and its copy run at a time (a lock folder, which
# works on Linux and macOS alike).
#   bash test/e2e-ctl/build.sh ARCH OUT     ARCH is x86_64 or aarch64
set -euo pipefail
cd "$(dirname "$0")/../.."

arch=$1
out=$2
case "$arch" in
  x86_64 | aarch64) ;;
  *)
    echo "build.sh: ARCH must be x86_64 or aarch64, not '$arch'" >&2
    exit 2
    ;;
esac

mkdir -p dist-server
lock=dist-server/.e2e-build.lock
waited=0
until mkdir "$lock" 2>/dev/null; do
  if [ "$waited" -ge 900 ]; then
    echo "build.sh: $lock has been held for 15 minutes; remove it if no build runs" >&2
    exit 1
  fi
  sleep 1
  waited=$((waited + 1))
done
trap 'rmdir "$lock"' EXIT

npm run -s build:server -- --arch "$arch" >&2
cp "dist-server/n8c-linux-$arch" "$out"
chmod 0755 "$out"

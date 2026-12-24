#!/usr/bin/env bash
# Installs the n8c server binary (for `n8c ctl`) on a Linux server, as /usr/local/bin/n8c.
#
#   curl -fsSL https://raw.githubusercontent.com/nullseal/n8c/main/install.sh | sudo bash
#   curl -fsSL https://raw.githubusercontent.com/nullseal/n8c/main/install.sh | sudo bash -s -- --version 0.9.2
#
# It downloads the binary for this machine and SHA256SUMS from the GitHub release, checks the
# binary against SHA256SUMS (and against --sha256, when given) and only then installs it.
# On your own machine use npm instead: npm install -g @nullseal/n8c
set -euo pipefail

# Everything runs from main, so a download that was cut off runs nothing.
main() {
  local releases="${N8C_RELEASES_URL:-https://github.com/nullseal/n8c/releases}"
  local version="" pin="" dir="/usr/local/bin"

  usage() {
    echo "usage: install.sh [--version <x.y.z>] [--sha256 <digest of the binary>] [--dir <folder>]" >&2
    exit 2
  }
  fail() {
    echo "install.sh: $*" >&2
    exit 1
  }

  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || usage
    case "$1" in
      --version) version="${2#v}" ;;
      --sha256) pin="$2" ;;
      --dir) dir="$2" ;;
      *) usage ;;
    esac
    shift 2
  done
  if [ -n "$version" ] && ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then usage; fi
  if [ -n "$pin" ] && ! [[ "$pin" =~ ^[0-9a-f]{64}$ ]]; then usage; fi
  [[ "$dir" == /* ]] || usage

  [ "$(uname -s)" = "Linux" ] ||
    fail "this script is only for Linux servers; on your own machine run: npm install -g @nullseal/n8c"
  local arch
  case "$(uname -m)" in
    x86_64 | amd64) arch="x86_64" ;;
    aarch64 | arm64) arch="aarch64" ;;
    *) fail "there is no n8c binary for $(uname -m), only for x86_64 and aarch64" ;;
  esac
  [ "$(id -u)" = "0" ] || fail "run it as root (sudo bash), since it writes $dir/n8c"
  local tool
  for tool in curl sha256sum install; do
    command -v "$tool" >/dev/null || fail "$tool is missing; install it and run this again"
  done
  [ -d "$dir" ] || fail "$dir is not a folder"

  local asset="n8c-linux-$arch" from tmp new="$dir/.n8c.new.$$"
  if [ -n "$version" ]; then from="$releases/download/v$version"; else from="$releases/latest/download"; fi
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp' '$new'" EXIT

  local file
  for file in SHA256SUMS "$asset"; do
    curl -fsSL --retry 3 -o "$tmp/$file" "$from/$file" ||
      fail "could not download $from/$file; releases before 0.9.2 have no server binary"
  done

  local want have
  want="$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")"
  [ -n "$want" ] || fail "SHA256SUMS has no line for $asset"
  have="$(sha256sum "$tmp/$asset" | cut -d' ' -f1)"
  [ "$have" = "$want" ] || fail "$asset has sha256 $have, SHA256SUMS says $want; nothing was installed"
  if [ -n "$pin" ] && [ "$have" != "$pin" ]; then
    fail "$asset has sha256 $have, --sha256 says $pin; nothing was installed"
  fi

  # Into the folder first, then one rename: a running n8c never sees half a file.
  install -m 755 -o root -g root "$tmp/$asset" "$new"
  mv -f "$new" "$dir/n8c"
  echo "installed $dir/n8c: $("$dir/n8c" --version)"
}

main "$@"

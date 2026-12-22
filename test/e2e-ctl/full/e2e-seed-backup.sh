#!/bin/sh
# Make one complete backup folder named and dated now (e2e test only; holds no real dump).
set -eu
dir=/var/backups/n8n/$(date -u +%Y%m%dT%H%M%SZ)_2.49.9
mkdir -p "$dir"
cat >"$dir/manifest.json" <<EOF
{
  "status": "complete",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "n8nVersion": "2.49.9",
  "files": []
}
EOF

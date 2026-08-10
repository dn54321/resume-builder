#!/usr/bin/env bash
# gen-key.sh — generate a 64-hex-character AES-256-GCM key (32 bytes).
#
# Usage:
#   ./gen-key.sh                 # one key
#   ./gen-key.sh 3               # three keys (one per line)
#   ./gen-key.sh | pbcopy        # copy to clipboard (macOS)
#
# These keys are used for RESUME_FIELD_ENCRYPTION_KEY and
# SESSION_ENCRYPTION_KEY in backend/.env and .env.docker.
set -euo pipefail

COUNT="${1:-1}"

if ! command -v openssl >/dev/null 2>&1; then
  echo "openssl not found — need it for cryptographically secure random bytes" >&2
  exit 1
fi

for i in $(seq 1 "$COUNT"); do
  openssl rand -hex 32
done

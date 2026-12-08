#!/usr/bin/env bash
# Creates ./secrets and ./.env for compose.yaml. Safe to re-run: existing files are kept.
# Client keys are shown once; only their SHA-256 digests are stored (in .env).
set -euo pipefail
cd "$(dirname "$0")"

umask 077
mkdir -p secrets
chmod 700 secrets

# Bind-mounted secret files must be readable by the container users (1000 for imap-mcp,
# 65532 for the gateway), so the files are 0644; the 0700 directory keeps other host users out.
if [ ! -f secrets/mcp_auth_token ]; then
  openssl rand -hex 32 | tr -d '\n' > secrets/mcp_auth_token
  chmod 644 secrets/mcp_auth_token
  echo "created secrets/mcp_auth_token (backend token, shared by imap-mcp and the gateway)"
fi
if [ ! -f secrets/imap_password ]; then
  : > secrets/imap_password
  chmod 644 secrets/imap_password
  echo "created empty secrets/imap_password: write your IMAP password into it (printf '%s' ... >)"
fi

if [ -f .env ]; then
  echo ".env exists; leaving client key hashes unchanged"
  exit 0
fi
readonly_key="$(openssl rand -hex 32)"
drafts_key="$(openssl rand -hex 32)"
hash() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
cat > .env <<ENV
IMAP_HOST=imap.example.test
IMAP_PORT=993
IMAP_USER=you@example.test
MAIL_FROM_ADDRESS=you@example.test
READONLY_KEY_HASH=sha256:$(hash "$readonly_key")
DRAFTS_KEY_HASH=sha256:$(hash "$drafts_key")
ENV
echo
echo "Client keys (shown once, store them in your agents' credential stores):"
echo "  /readonly/mcp  Authorization: Bearer $readonly_key"
echo "  /drafts/mcp    Authorization: Bearer $drafts_key"

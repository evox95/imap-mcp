#!/usr/bin/env bash
# End-to-end test of the Docker image against the local test Dovecot.
# Requires: docker, node, the test Dovecot (test/dovecot). Synthetic data only.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
IMAGE="${IMAGE:-imap-mcp:e2e}"
NAME="imap-mcp-e2e"
PORT="${E2E_PORT:-13005}"
work="$(mktemp -d)"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

./test/dovecot/gen-certs.sh
docker compose -f test/dovecot/docker-compose.yml up -d --wait >/dev/null
[ "${SKIP_BUILD:-0}" = 1 ] || docker build -q -t "$IMAGE" --build-arg VERSION=0.1.0-e2e . >/dev/null

user="e2e-$(date +%s)@example.test"
token="$(openssl rand -hex 32)"
printf '%s' 'test-password' > "$work/imap_password"
printf '%s\n' "$token" > "$work/mcp_auth_token"
cp test/dovecot/certs/ca.crt "$work/ca.crt"
# The container user (UID 1000) differs from the CI runner user: make the
# throwaway test secrets readable to it. mktemp -d creates the directory with mode 700.
chmod 755 "$work"
chmod 644 "$work"/*
node test/e2e/seed.mjs "$user" test/dovecot/certs/ca.crt

run() {
  docker run -d --name "$NAME" --init --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --memory 128m --pids-limit 100 --network imap-mcp-test_default -p "127.0.0.1:$PORT:3005" \
    -v "$work:/run/secrets:ro" \
    -e IMAP_HOST=dovecot -e IMAP_PORT=31993 -e IMAP_USER="$user" \
    -e IMAP_PASSWORD_FILE=/run/secrets/imap_password -e MCP_AUTH_TOKEN_FILE=/run/secrets/mcp_auth_token \
    -e IMAP_TLS_CA_FILE=/run/secrets/ca.crt -e MAIL_ACCESS_MODE=drafts -e MAIL_FROM_ADDRESS=owner@example.test \
    -e MCP_ALLOWED_HOSTS=localhost,127.0.0.1 -e LOG_LEVEL=debug "$IMAGE" >/dev/null
}
wait_healthy() {
  for _ in $(seq 1 60); do
    s="$(docker inspect -f '{{.State.Health.Status}}' "$NAME")"
    [ "$s" = healthy ] && return 0
    sleep 1
  done
  docker logs "$NAME"; echo "container did not become healthy"; exit 1
}

echo "== start (read-only rootfs, cap_drop ALL, no-new-privileges, 128m)"
run
wait_healthy
echo "user: $(docker exec "$NAME" id -u)"
curl -fsS "http://127.0.0.1:$PORT/health"; echo
curl -fsS "http://127.0.0.1:$PORT/ready"; echo
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/mcp" -H 'content-type: application/json' -d '{}')"
[ "$code" = 401 ] || { echo "expected 401 without token, got $code"; exit 1; }
echo "unauthenticated /mcp -> 401"

echo "== SDK client"
node test/e2e/client.mjs "http://127.0.0.1:$PORT/mcp" "$token" first

if [ "${SKIP_INSPECTOR:-0}" != 1 ]; then
  echo "== MCP Inspector CLI"
  npm_config_cache="${NPM_CACHE:-/tmp/imap-mcp-npm-cache}" npx -y @modelcontextprotocol/inspector@2.18.0 --cli "http://127.0.0.1:$PORT/mcp" --transport http \
    --header "Authorization: Bearer $token" --method tools/list | node -e '
      let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).tools.map(x=>x.name);console.log("inspector tools:",t.join(","));if(t.length!==7)process.exit(1)})'
fi

echo "== write attempts on read-only rootfs"
docker exec "$NAME" sh -c 'touch /app/x 2>/dev/null && echo WRITABLE || echo "rootfs read-only"'

echo "== graceful stop (SIGTERM)"
t0=$(date +%s)
docker stop -t 20 "$NAME" >/dev/null
echo "stopped in $(( $(date +%s) - t0 ))s, exit code $(docker inspect -f '{{.State.ExitCode}}' "$NAME")"
[ "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = 0 ] || { docker logs "$NAME"; exit 1; }

echo "== restart: idempotency survives"
docker start "$NAME" >/dev/null
wait_healthy
node test/e2e/client.mjs "http://127.0.0.1:$PORT/mcp" "$token" after-restart

echo "== logs contain no secrets or message content"
logs="$(docker logs "$NAME" 2>&1)"
for s in test-password "$token" "$user" secret-body-marker "E2E first" alice@example.test bob@example.test e2e-key-1; do
  if grep -qF -- "$s" <<<"$logs"; then echo "LEAK: '$s' found in logs"; exit 1; fi
done
echo "log lines: $(wc -l <<<"$logs")"
docker stats --no-stream --format 'memory: {{.MemUsage}}' "$NAME"
echo "E2E OK"

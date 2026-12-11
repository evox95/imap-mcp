# Deployment and updates

This guide covers production deployment with Docker Compose, exposing the endpoint safely, running several mailboxes, and updating.

## Requirements

- Docker Engine with Compose v2, on `linux/amd64` or `linux/arm64`.
- An IMAP account reachable over IMAPS (port 993) or STARTTLS (port 143).
- Outbound network access from the container to the IMAP server only.

## Deploy

1. Copy [compose.yaml](../compose.yaml) to a directory on the host.
2. Create `secrets/imap_password` and `secrets/mcp_auth_token`. The container runs as UID 1000 and must be able to read them:

   ```sh
   mkdir -p secrets
   printf '%s' 'your-imap-password' > secrets/imap_password
   openssl rand -hex 32 > secrets/mcp_auth_token
   sudo chown 1000:1000 secrets/* && chmod 400 secrets/*
   ```

3. Set the IMAP settings in `.env` next to `compose.yaml`. `IMAP_HOST` and `IMAP_USER` are required. See the configuration table in the [README](../README.md#configuration).
4. Start the service and check readiness:

   ```sh
   docker compose up -d
   docker compose ps          # STATUS shows (healthy)
   curl http://127.0.0.1:3005/ready
   ```

`/health` reports that the process is running. `/ready` reports whether the IMAP login works; it checks at most once every 30 seconds. Neither returns configuration or mailbox details.

## Hardening already in compose.yaml

- `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, non-root user, memory and PID limits.
- `init: true` for signal forwarding and process reaping.
- The port is published on `127.0.0.1` only.
- Log rotation for the JSON log driver.

## Exposing the endpoint

Don't publish `/mcp` to the internet without TLS and an additional access control. Choose one:

- **Same Docker network.** Put n8n or your gateway on the same network as imap-mcp and remove the `ports` section. Set `MCP_ALLOWED_HOSTS` to the service name, for example `imap-mcp`. Without it, `/mcp` accepts only `localhost` and `127.0.0.1` as `Host`, and other names get 403.
- **Gateway.** Use agentgateway for per-agent keys, routes, and tool filtering. See [integrations/agentgateway.md](integrations/agentgateway.md).
- **Reverse proxy.** Terminate TLS in a proxy such as Caddy and restrict source addresses. See [integrations/caddy.md](integrations/caddy.md).

When a browser-based client calls the endpoint, add its origin to `MCP_ALLOWED_ORIGINS`.

## Several mailboxes

Run one service per mailbox, each with its own secrets, token, and port or network alias. A token gives access to exactly one mailbox, which keeps permissions easy to reason about.

## Logs and monitoring

Logs are JSON lines on stderr, for example:

```json
{
  "time": "2026-12-08T15:43:14.474Z",
  "level": "info",
  "msg": "tool call",
  "request_id": "bef94d44-…",
  "tool": "mail_list_recent",
  "status": "ok",
  "duration_ms": 72,
  "result_count": 2
}
```

They work with `docker logs`, Grafana Loki, and other collectors. Set `LOG_LEVEL=debug` to also log each HTTP request (method, path, status, duration). Logs never contain addresses, subjects, bodies, search terms, or tokens.

## Updating

Images are tagged with the exact version (for example `0.2.0`), the minor line (`0.2`), and `latest`. Pin the exact version, or a digest, in production.

1. Read the [CHANGELOG](../CHANGELOG.md) for the new version, especially any configuration changes.
2. Change the image tag in `compose.yaml`.
3. Pull and restart:

   ```sh
   docker compose pull
   docker compose up -d
   docker compose ps
   ```

The server keeps no local state. Draft idempotency keys live in the mailbox (as Message-IDs in the drafts folder), so they keep working across restarts and updates. The draft rate counter starts again at zero.

To roll back, set the previous tag and run the same commands.

## Verifying a release image

Release images include an SBOM and a build provenance attestation. With the GitHub CLI:

```sh
gh attestation verify oci://ghcr.io/evox95/imap-mcp:0.2.0 --owner evox95
```

## Shutdown behavior

On `SIGTERM` the server stops accepting connections, gives running operations up to 10 seconds to finish, then closes the remaining IMAP connections and exits. The provided `compose.yaml` sets `stop_grace_period: 20s`, so Docker waits for this before it kills the process. A draft whose APPEND is interrupted is reported as `AMBIGUOUS_RESULT`; retry it with the same `idempotency_key`.

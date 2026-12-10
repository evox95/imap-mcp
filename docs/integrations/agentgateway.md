# agentgateway

[agentgateway](https://agentgateway.dev) is a proxy for MCP traffic. Put it in front of imap-mcp when several agents need different access: each agent gets its own key and its own list of allowed tools, and imap-mcp keeps one backend token that no agent ever sees.

The example in [examples/agentgateway](../../examples/agentgateway) was tested with agentgateway v1.8.1 and imap-mcp 0.1.0. Config keys can change between agentgateway versions, so run `--validate-only` (below) after any upgrade.

## Architecture

```
agent (n8n, MCP client, ...)                 Authorization: Bearer <client key>
        |
        v   127.0.0.1:3000   (network: edge)
  agentgateway  --- /readonly/mcp  : read tools only
        |       --- /drafts/mcp    : read tools + draft tools
        v   Authorization: Bearer <backend token from file>   (network: internal)
     imap-mcp   http://imap-mcp:3005/mcp
        |
        v   (network: egress)
   your IMAP server
```

- `internal` is a Docker `internal: true` network. The gateway and imap-mcp are on it, and nothing on it can reach the outside.
- `edge` carries the one published port. Only the gateway is published, and only on `127.0.0.1:3000`. imap-mcp has no published port.
- `egress` is for imap-mcp only, so it can reach your IMAP server.

To make the gateway reachable from another machine, put a TLS reverse proxy in front of it (see [Caddy](caddy.md)). Don't change the `127.0.0.1` binding to `0.0.0.0`.

## Run it

```sh
cd examples/agentgateway
./generate-secrets.sh                                  # creates secrets/ and .env, prints the client keys once
$EDITOR .env                                           # IMAP_HOST, IMAP_USER, MAIL_FROM_ADDRESS
printf '%s' 'your-imap-password' > secrets/imap_password
docker compose up -d
```

`secrets/` and `.env` are in the example's `.gitignore`. Don't commit them.

Check that it works (use the keys the script printed):

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3000/readonly/mcp   # 401: no key
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3000/other/mcp      # 404: unknown path
```

Then connect an MCP client to `http://127.0.0.1:3000/readonly/mcp` (or `/drafts/mcp`) with `Authorization: Bearer <client key>`. For example with the [MCP Inspector](inspector.md), or from n8n (see below).

## The backend token

imap-mcp requires a bearer token. The gateway sends it on every request to imap-mcp, read from a file:

```yaml
backendAuth:
  key:
    value:
      file: /run/secrets/imap_mcp_token
```

In `compose.yaml` the same `secrets/mcp_auth_token` file is mounted into imap-mcp (as `MCP_AUTH_TOKEN_FILE`, to check the token) and into the gateway (as `imap_mcp_token`, to send it). The token is not in `config.yaml`, not in `.env` and not in an environment variable. agentgateway watches the file, so rotating the token means writing a new value to the file and restarting imap-mcp.

`generate-secrets.sh` makes the secret files readable by the container users (mode 0644) inside a directory that only you can open (0700). If other users on the host must not read the token, don't relax that directory.

## Client keys

Agents authenticate to the gateway with their own keys. They are independent of the backend token: a leaked client key doesn't reveal the token, and replacing a client key doesn't touch imap-mcp.

- The gateway checks `apiKey` in `strict` mode, so a request with no key, or a wrong key, gets 401. (`optional` mode, the default, lets requests without a key through; don't use it.)
- `config.yaml` holds only SHA-256 digests (`keyHash: "sha256:<hex>"`), taken from `$READONLY_KEY_HASH` and `$DRAFTS_KEY_HASH`. The gateway expands these environment variables when it loads the file. The plain keys exist only where you store them for your agents.
- The gateway removes the client's `Authorization` header and sends its own to imap-mcp, so a client key never reaches imap-mcp.
- A key for `/readonly/mcp` does not work on `/drafts/mcp`, and the other way round (tested: 401).

To rotate a key, make a new random value, hash it, and put the digest into `.env`:

```sh
key="$(openssl rand -hex 32)"
printf 'sha256:%s\n' "$(printf '%s' "$key" | sha256sum | cut -d' ' -f1)"   # goes into .env
echo "$key"                                                                # goes into the agent
docker compose up -d                                                       # recreates the gateway with the new hash
```

## One route per agent kind

Each route has its own key and its own tool list. Give an agent the route with the least access it needs, and add a route when a new kind of agent needs a different set. The example has two:

| Route           | Tools allowed                                                                            | Use for                     |
| --------------- | ---------------------------------------------------------------------------------------- | --------------------------- |
| `/readonly/mcp` | `mail_list_folders`, `mail_list_recent`, `mail_search`, `mail_read`, `mail_count_unread` | summaries, search           |
| `/drafts/mcp`   | the above plus `mail_create_draft`, `mail_reply_draft`                                   | agents that prepare replies |

Neither route can send mail: imap-mcp has no send tool.

## Tool filtering is a second layer, not the first

Each route has an `mcpAuthorization` allow rule, for example:

```yaml
mcpAuthorization:
  rules:
    - allow: 'mcp.tool.name in ["mail_list_folders", "mail_list_recent", "mail_search", "mail_read", "mail_count_unread"]'
```

From the agentgateway docs: "If a tool or other resource is not allowed, the gateway automatically filters it from the `list` response, so unauthorized clients never see it", and "A call to a denied item is answered as if the item did not exist, with JSON-RPC error `-32602`."

Tested with v1.8.1: `tools/list` on `/readonly/mcp` returns 5 tools and on `/drafts/mcp` returns 7. A `mail_create_draft` call on `/readonly/mcp` is refused with `-32602` ("unknown resource"), and the same call on `/drafts/mcp` creates the draft.

This is defense in depth. imap-mcp enforces its own `MAIL_ACCESS_MODE` and `IMAP_ALLOWED_FOLDERS`, and it validates every tool argument, whatever the gateway does. The gateway only narrows what imap-mcp allows; it can't widen it. In the example compose file imap-mcp runs in `drafts` mode so that `/drafts/mcp` works, which means the gateway's `/readonly` route is what keeps draft tools away from read-only agents. If you only need read access, set `MAIL_ACCESS_MODE: readonly` in `compose.yaml`: then no route can write, even with a mistake in `config.yaml`.

Use `allow` rules. The docs say a `deny` rule that can't be evaluated denies nothing, so a deny-list can fail open; an allow-list fails closed.

## Logging

Mail text must not end up in gateway logs.

- Keep the log level at `info` (the default). Don't raise it to `debug` or `trace` on a gateway that handles real mail.
- The default access log doesn't contain tool arguments or results. The values `mcp.tool.arguments` and `mcp.tool.result` exist as log fields in agentgateway; the example doesn't log them, and you should not add them to an `accessLog` configuration. Arguments contain search terms, addresses and draft text, and results contain message bodies.
- Tested with v1.8.1: after reading and drafting synthetic mail through both routes, the gateway log contained no subjects, addresses, body text or keys.
- The gateway logs an `error` line for the GET request that MCP clients send to open an event stream. imap-mcp answers it with 405, which is expected and harmless.
- imap-mcp's own logs follow the same rule: it logs no mail content at `info`.

Logs from other components can still hold mail (n8n execution history, model provider logs). See [n8n](n8n.md#execution-data-retention).

## Validate the config

```sh
printf 'throwaway' > /tmp/validate-token
docker run --rm \
  -e READONLY_KEY_HASH=sha256:$(printf x | sha256sum | cut -d' ' -f1) \
  -e DRAFTS_KEY_HASH=sha256:$(printf y | sha256sum | cut -d' ' -f1) \
  -v "$PWD/config.yaml:/etc/agentgateway/config.yaml:ro" \
  -v /tmp/validate-token:/run/secrets/imap_mcp_token:ro \
  cr.agentgateway.dev/agentgateway:v1.8.1 \
  --validate-only -f /etc/agentgateway/config.yaml
rm /tmp/validate-token
```

The hashes and the token here are throwaway values. Validation reads the token file, so it must exist, but it checks only the structure of the config.

## Use it from n8n

Join the n8n container to the gateway's `edge` network (compose project name `imap-mcp-gateway`, so the network is `imap-mcp-gateway_edge`):

```sh
docker network connect imap-mcp-gateway_edge n8n
docker exec n8n wget -S -O /dev/null http://agentgateway:3000/readonly/mcp 2>&1 | head -3     # HTTP/1.1 401 Unauthorized: the gateway is reachable
```

Joining `edge` and not `internal` keeps n8n away from imap-mcp itself: its only way to mail is through the gateway.

In the n8n credential (Bearer Auth) use the client key, not the backend token. Use the endpoint `http://agentgateway:3000/readonly/mcp` for the summary and search workflows and `http://agentgateway:3000/drafts/mcp` for the draft workflows. The example workflows in [examples/n8n](../../examples/n8n/README.md) were run through both routes with v1.8.1. Use one credential per route, so a read-only workflow never holds the drafts key.

## One gateway route per mailbox

In request mode, a route can also carry the mailbox itself with `requestHeaderModifier`, so one imap-mcp instance serves every mailbox and each agent only knows its own route's key. See [request-credentials.md](../request-credentials.md#agentgateway).

## Limits of this example

- One gateway listener, plain HTTP on loopback. There is no TLS between your agents and the gateway; add a proxy or keep the agents on the same host or Docker network.
- Client keys are static. They identify a route, not a person. If you need per-user identity or expiry, agentgateway supports JWT authentication; that isn't covered here.
- The `compose.yaml` shipped here was run through an override that attached it to a test IMAP network, because the test server was local. The gateway config and routes are the shipped ones.

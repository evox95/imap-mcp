# imap-mcp

A small, self-hosted [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server that lets AI agents search and read one IMAP mailbox, and optionally save drafts. It never sends email, and the agent never sees the IMAP credentials.

It works with any MCP client that supports Streamable HTTP or stdio, including n8n, Claude Code, OpenAI Codex, agentgateway, and MCP Inspector.

> **Status:** v0.2.0. Tested against Dovecot 2.4 (see [What has been tested](#what-has-been-tested)). Review the [security model](#security) before you connect a real mailbox.

## Why

Agents that triage, summarize, or answer email need mailbox access. Handing them an IMAP password, or a general-purpose mail API, gives them far more than they need. imap-mcp sits between the agent and the mail server:

- The administrator configures the server, account, and allowed folders. The agent can't change them.
- Reading never changes a message. Folders are opened read-only and bodies are fetched with `BODY.PEEK`.
- Writing is limited to adding drafts to the drafts folder. A person reviews and sends them.
- Every limit (folders, tools, sizes, rates, timeouts) is enforced by the server, not by the agent's good behavior.

## Features

- Seven MCP tools: list folders, list recent messages, search, read, count unread, create a draft, create a reply draft.
- Two access modes: `readonly` (default) and `drafts`.
- Server-side IMAP search with Unicode support, paginated results, and stable message identity (folder + UID + UIDVALIDITY).
- MIME parsing of plain text, HTML-only, multipart, and legacy charsets. HTML is converted to text; nothing remote is ever loaded.
- Reply drafts with correct recipients, `Re:` subject, `In-Reply-To`, and `References`.
- Idempotent draft creation that survives restarts, with no database.
- Optional request mode: one instance serves many mailboxes, with credentials kept in n8n or a gateway instead of on the server.
- Bearer-token authentication, Origin and Host validation, folder and tool allowlists.
- Concurrency, queue, timeout, size, and rate limits. Structured JSON logs without message content.
- Docker image for `linux/amd64` and `linux/arm64`. Runs as non-root with a read-only root filesystem. Measured at about 50 MiB of memory when idle and under 100 MiB after reading a 4.7 MB message.
- No telemetry. The server connects only to the configured IMAP server.

## Architecture

```
AI agent ──▶ MCP client ──▶ imap-mcp ──IMAPS/STARTTLS──▶ IMAP server
              (n8n, Claude Code,   │
               Codex, gateway…)    └─ holds the IMAP credentials, enforces all limits
```

Optionally, put an MCP gateway such as agentgateway in front for client authentication, per-agent routes, and tool filtering. See [docs/architecture.md](docs/architecture.md) for the module layout and design decisions.

## Quick start

You need Docker with Compose, an IMAP account, and the ability to keep a secret file on the host.

1. Download the Compose file:

   ```sh
   mkdir imap-mcp && cd imap-mcp
   curl -fsSLO https://raw.githubusercontent.com/evox95/imap-mcp/v0.2.0/compose.yaml
   ```

2. Create the secrets. The container runs as UID 1000, so it must be able to read them:

   ```sh
   mkdir -p secrets
   printf '%s' 'your-imap-password' > secrets/imap_password
   openssl rand -hex 32 > secrets/mcp_auth_token
   sudo chown 1000:1000 secrets/* && chmod 400 secrets/*
   ```

3. Create a `.env` file next to `compose.yaml`:

   ```sh
   IMAP_HOST=imap.example.com
   IMAP_USER=assistant@example.com
   # Optional: MAIL_ACCESS_MODE=drafts and MAIL_FROM_ADDRESS=assistant@example.com
   ```

4. Start it and check that it can log in:

   ```sh
   docker compose up -d
   curl http://127.0.0.1:3005/ready   # {"status":"ready"}
   ```

5. Connect an MCP client to `http://127.0.0.1:3005/mcp` with the header `Authorization: Bearer <contents of secrets/mcp_auth_token>`. For example, with MCP Inspector:

   ```sh
   npx @modelcontextprotocol/inspector --cli http://127.0.0.1:3005/mcp --transport http \
     --header "Authorization: Bearer $(cat secrets/mcp_auth_token)" --method tools/list
   ```

You don't need Node.js, npm, or a local build. The endpoint listens on `127.0.0.1` only. To reach it from other machines, use a reverse proxy or gateway with TLS. See [docs/deployment.md](docs/deployment.md).

## MCP tools

All tools return `structuredContent` (with an output schema) and the same JSON as text content.

| Tool                | Mode   | What it does                                                                                                                                          |
| ------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mail_list_folders` | both   | Lists allowed folders with path, delimiter, and SPECIAL-USE flag.                                                                                     |
| `mail_list_recent`  | both   | Newest messages in a folder, metadata only. Supports `limit`, `cursor`, and `unread_only`.                                                            |
| `mail_search`       | both   | Server-side search by `from`, `to` (To or Cc), `subject`, `body`, `since`, `before`, `unread_only`, and `has_attachments`. Paginated, metadata only.  |
| `mail_read`         | both   | One message: headers, plain-text body, and attachment metadata. Requires `folder`, `uid`, and `uidvalidity`.                                          |
| `mail_count_unread` | both   | Unread and total counts from IMAP `STATUS`.                                                                                                           |
| `mail_create_draft` | drafts | Saves a new plain-text draft (`to`, `cc`, `bcc`, `subject`, `body_text`, `idempotency_key`).                                                          |
| `mail_reply_draft`  | drafts | Saves a reply draft to a message (`source_folder`, `source_uid`, `source_uidvalidity`, `body_text`, `reply_all`, `include_quote`, `idempotency_key`). |

Errors are returned as tool errors with a stable code, for example `{"error":{"code":"UIDVALIDITY_MISMATCH","message":"…","retryable":false}}`. The full list is in [docs/architecture.md](docs/architecture.md#error-codes).

Messages are identified by folder, UID, and UIDVALIDITY. If the folder was reset or the message was moved, `mail_read` fails instead of returning a different message.

## Access modes

**`readonly`** (default) registers only the five read tools. The draft service also refuses to run in this mode, so a draft can't be created even through a code path the tool list doesn't show.

**`drafts`** adds the two draft tools. Drafts are appended to the drafts folder with the `\Draft` and `\Seen` flags. The server:

- never sends mail. It contains no SMTP code;
- never modifies, flags, moves, or deletes existing messages, including the message being answered;
- fixes the sender to `MAIL_FROM_ADDRESS` and `MAIL_FROM_NAME`;
- writes plain text only: no attachments, no HTML, no custom headers;
- finds the drafts folder through SPECIAL-USE, or uses `IMAP_DRAFTS_FOLDER`. It never falls back to INBOX and never creates folders.

> **Important:** These are limits of imap-mcp, not of the mailbox account. The same credentials can still delete or send mail through other software. If your provider supports it, give imap-mcp a dedicated account or app password with the least access available.

## Use cases

- Daily summary of new mail with the messages that need attention.
- A chat assistant that finds and summarizes past correspondence.
- Draft replies prepared by an agent and reviewed by a person before sending.
- Scheduled inbox classification for a shared support or sales mailbox.

Ready-to-import n8n workflows for these are in [examples/n8n](examples/n8n).

## Configuration

Configure the server with environment variables. Secrets can also be read from files: set `IMAP_PASSWORD_FILE` or `MCP_AUTH_TOKEN_FILE` instead of the variable. If both the variable and its `_FILE` variant are set, the server refuses to start, so there is no hidden precedence. Invalid configuration stops the server with a message that names the variable but never prints its value. A commented template is in [.env.example](.env.example).

| Variable                       | Default                              | Description                                                                                                                                             |
| ------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IMAP_CREDENTIALS_SOURCE`      | `config`                             | `config`: one mailbox from this configuration. `request`: the mailbox comes in request headers; see [request credentials](docs/request-credentials.md). |
| `IMAP_HOST`                    | required                             | IMAP server host name.                                                                                                                                  |
| `IMAP_TLS_MODE`                | `implicit`                           | `implicit` (IMAPS) or `starttls` (upgrade required; cleartext is never used).                                                                           |
| `IMAP_PORT`                    | `993` / `143`                        | Depends on `IMAP_TLS_MODE`.                                                                                                                             |
| `IMAP_USER`                    | required (config mode)               | Login name.                                                                                                                                             |
| `IMAP_PASSWORD` / `_FILE`      | required (config mode)               | Password or app password.                                                                                                                               |
| `IMAP_TLS_CA_FILE`             | none                                 | PEM file with a private CA to trust. Certificate verification can't be turned off.                                                                      |
| `IMAP_TLS_SERVERNAME`          | none                                 | TLS server name when `IMAP_HOST` is an IP address.                                                                                                      |
| `IMAP_ALLOWED_HOSTS`           | none                                 | Request mode, required: host names or `*.domain` patterns a request may name.                                                                           |
| `IMAP_ALLOWED_PORTS`           | `993,143`                            | Request mode: ports a request may name.                                                                                                                 |
| `IMAP_ALLOW_PRIVATE_ADDRESSES` | `false`                              | Request mode: allow hosts that resolve to private or local addresses.                                                                                   |
| `MAIL_ACCESS_MODE`             | `readonly`                           | `readonly` or `drafts`.                                                                                                                                 |
| `IMAP_ALLOWED_FOLDERS`         | `INBOX`                              | Comma-separated folder paths exactly as the server lists them (only INBOX is case-insensitive), or `*` for all folders.                                 |
| `IMAP_DRAFTS_FOLDER`           | SPECIAL-USE `\Drafts`                | Folder for drafts. Must exist. Can't be INBOX.                                                                                                          |
| `MAIL_FROM_ADDRESS`            | none                                 | Sender of drafts. Required in `drafts` mode.                                                                                                            |
| `MAIL_FROM_NAME`               | none                                 | Sender display name.                                                                                                                                    |
| `MAIL_SENDER_ALIASES`          | none                                 | Other addresses of this mailbox, excluded from reply-all.                                                                                               |
| `MCP_AUTH_TOKEN` / `_FILE`     | required for HTTP                    | Bearer token, at least 32 printable characters.                                                                                                         |
| `MCP_ALLOWED_ORIGINS`          | none                                 | Browser origins allowed to call `/mcp`. A request with any other `Origin` gets 403.                                                                     |
| `MCP_ALLOWED_HOSTS`            | `localhost`, `127.0.0.1`, `[::1]`    | Accepted `Host` header values for `/mcp` (DNS rebinding protection). Other host names get 403. `*` turns the check off.                                 |
| `MCP_ALLOWED_TOOLS`            | all tools of the mode                | Comma-separated subset of tools for this instance.                                                                                                      |
| `DEFAULT_SEARCH_RESULTS`       | `20`                                 | Default `limit` for list and search.                                                                                                                    |
| `MAX_SEARCH_RESULTS`           | `100`                                | Maximum `limit`.                                                                                                                                        |
| `MAX_MESSAGE_BYTES`            | `5242880`                            | Largest message fetched. Larger messages are fetched partially and marked truncated.                                                                    |
| `MAX_MESSAGE_BODY_LENGTH`      | `50000`                              | Maximum characters of body text returned.                                                                                                               |
| `MAX_RESPONSE_BYTES`           | `1048576`                            | Upper bound of one tool response.                                                                                                                       |
| `MAX_CONCURRENT_REQUESTS`      | `3`                                  | Parallel IMAP operations, which is also the maximum number of IMAP connections.                                                                         |
| `MAX_QUEUED_REQUESTS`          | `20`                                 | Waiting operations before new ones fail with `BUSY`.                                                                                                    |
| `CONNECTION_TIMEOUT_MS`        | `10000`                              | TCP, TLS, and greeting timeout.                                                                                                                         |
| `REQUEST_TIMEOUT_MS`           | `30000`                              | Deadline per operation, queue wait included.                                                                                                            |
| `MAX_DRAFTS_PER_HOUR`          | `20`                                 | Drafts per rolling hour. The counter is in memory and resets on restart.                                                                                |
| `MAX_DRAFT_BODY_LENGTH`        | `50000`                              | Maximum draft body characters.                                                                                                                          |
| `MAX_DRAFT_RECIPIENTS`         | `10`                                 | Maximum To + Cc + Bcc per draft.                                                                                                                        |
| `HOST`                         | `127.0.0.1` (`0.0.0.0` in the image) | Listen address.                                                                                                                                         |
| `PORT`                         | `3005`                               | Listen port.                                                                                                                                            |
| `LOG_LEVEL`                    | `info`                               | `debug`, `info`, `warn`, or `error`.                                                                                                                    |

## Integrations

| Client                                                                 | Guide                                                                  |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| n8n (AI Agent with MCP Client Tool, and deterministic MCP Client node) | [docs/integrations/n8n.md](docs/integrations/n8n.md)                   |
| Claude Code                                                            | [docs/integrations/claude-code.md](docs/integrations/claude-code.md)   |
| OpenAI Codex                                                           | [docs/integrations/codex.md](docs/integrations/codex.md)               |
| agentgateway                                                           | [docs/integrations/agentgateway.md](docs/integrations/agentgateway.md) |
| MCP Inspector                                                          | [docs/integrations/inspector.md](docs/integrations/inspector.md)       |
| Caddy reverse proxy                                                    | [docs/integrations/caddy.md](docs/integrations/caddy.md)               |

### Mailboxes from n8n or a gateway (request mode)

With `IMAP_CREDENTIALS_SOURCE=request`, one instance serves many mailboxes. n8n (a **Multiple Headers Auth** credential) or agentgateway (route headers) sends `X-IMAP-Host`, `X-IMAP-User`, and `X-IMAP-Password` with each request, and the hosts are limited by `IMAP_ALLOWED_HOSTS`. Passwords are then managed in n8n or the gateway, not on the server. This also means that anyone who can use the n8n credential can read the password. Read [docs/request-credentials.md](docs/request-credentials.md) before you choose it.

### stdio transport

For a local client that starts the server itself, run it with `--stdio`. stdio has no bearer token: whoever can start the process can use the mailbox, so the operating system account is the security boundary.

```sh
docker run -i --rm --read-only --cap-drop ALL \
  -e IMAP_HOST -e IMAP_USER -e IMAP_PASSWORD \
  ghcr.io/evox95/imap-mcp:0.2.0 --stdio
```

## Security

- **Credentials:** The IMAP host, account, and password come only from the administrator's configuration. No tool accepts a host, port, user, password, file path, URL, or raw IMAP command.
- **Transport:** Every `/mcp` request needs the bearer token, which is compared in constant time. `Origin` and `Host` are validated as the MCP specification requires, and the endpoint is published on localhost by default.
- **TLS:** IMAPS or mandatory STARTTLS with certificate verification, TLS 1.2 or later. Verification can't be disabled. Use `IMAP_TLS_CA_FILE` for a private CA.
- **Untrusted content:** Email is third-party content and can contain prompt-injection attempts. The server never follows links, never loads images or other remote resources, and never runs scripts. Tool descriptions warn about it, and `mail_read` results mark the body as untrusted data. This lowers the risk; it can't remove it. Creating a draft is still a write that a manipulated model could start, so keep a person in the loop before anything is sent.
- **Data handling:** Nothing is cached or stored on disk. Logs contain request IDs, tool names, durations, counts, and error codes, but never addresses, subjects, bodies, search terms, or tokens.
- **Your data path:** Message content returned to an MCP client can travel on to your model provider, and can be stored in gateway logs or n8n execution history. Self-hosting imap-mcp doesn't mean the data stays on your infrastructure. Configure retention in those systems.

Read the [threat model](docs/threat-model.md) for the risks that remain. To report a vulnerability, follow [SECURITY.md](SECURITY.md); don't open a public issue.

## Limitations

- In config mode, one mailbox per instance: run one container per mailbox, or use request mode.
- Search behavior depends on the IMAP server. Matching rules, charset support, and full-text indexing differ; see [docs/search.md](docs/search.md). `has_attachments` is derived from the message structure and filtered after the IMAP search.
- No attachment download, draft editing, flag changes, sending, or OAuth2 for IMAP in v0.2.0.
- Servers without UIDPLUS don't return a UID for new drafts, so `uid` is `null`.
- Draft idempotency doesn't guarantee exactly-once delivery. It can't detect a draft that a person deleted between two attempts. See [docs/architecture.md](docs/architecture.md#key-decisions).
- The draft rate limit is kept in memory and resets on restart.
- `reply_all` refuses source messages with 100 or more To or Cc addresses, because only the first 100 are read.

## What has been tested

Automated tests run against Dovecot 2.4.5 in Docker with synthetic messages: unit tests, IMAP integration tests, MCP protocol tests over Streamable HTTP, and an end-to-end test of the Docker image with the MCP SDK client and MCP Inspector 2.18.0.

Manual checks:

- Claude Code 2.1.282 listed and called the tools over Streamable HTTP.
- Request mode (v0.2.0): n8n 3.5.4 used two mailboxes through one instance with Multiple Headers Auth credentials, and agentgateway 1.8.1 injected a mailbox into a route.
- Codex CLI 0.170.0 accepted and listed the server configuration. A model-driven tool call through Codex wasn't run.
- Drafts created by imap-mcp appeared in the Drafts folder of Roundcube 1.7.7, were recognized as drafts, and opened in the composer with recipients, subject, and quote. When a draft is edited, the mail client may replace the From address with its own configured identity, so set `MAIL_FROM_ADDRESS` to the identity the account uses.

Other IMAP servers (Gmail, Microsoft 365, Fastmail, and others) and other mail clients (Thunderbird, Apple Mail, Outlook) haven't been tested yet. Reports are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Troubleshooting

| Symptom                                    | Likely cause                                                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server exits with `Invalid configuration`  | A required variable is missing, or both `NAME` and `NAME_FILE` are set. The message names the variable.                                                            |
| `401 Unauthorized`                         | The header must be exactly `Authorization: Bearer <token>`. Check for a trailing newline in your client's copy of the token.                                       |
| `403` on `/mcp`                            | The `Origin` isn't in `MCP_ALLOWED_ORIGINS`, or the `Host` isn't in `MCP_ALLOWED_HOSTS`. Behind a proxy or gateway, add the host name it uses, such as `imap-mcp`. |
| `/ready` returns `not_ready`               | Login failed: the host, port, TLS mode, credentials, or certificate is wrong. Run a tool to see the error code.                                                    |
| `IMAP_UNAVAILABLE` with "TLS verification" | The server certificate isn't trusted. For a private CA, set `IMAP_TLS_CA_FILE`.                                                                                    |
| `FOLDER_NOT_ALLOWED`                       | Add the exact path, as shown by your mail client or `mail_list_folders` with `*`, to `IMAP_ALLOWED_FOLDERS`.                                                       |
| `DRAFTS_FOLDER_UNAVAILABLE`                | The server doesn't flag a `\Drafts` folder. Set `IMAP_DRAFTS_FOLDER`.                                                                                              |
| `BUSY` or `TIMEOUT`                        | Too many parallel calls, or a slow server. Tune `MAX_CONCURRENT_REQUESTS`, `MAX_QUEUED_REQUESTS`, and `REQUEST_TIMEOUT_MS`.                                        |

## Development

```sh
npm ci
npm run lint && npm run typecheck && npm test
./test/dovecot/gen-certs.sh && docker compose -f test/dovecot/docker-compose.yml up -d --wait
npm run test:integration
./test/e2e/docker-e2e.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

---

Developed and maintained by BESTCODING — https://bestcoding.net

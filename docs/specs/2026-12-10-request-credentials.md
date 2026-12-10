# Mailbox credentials from the request

Status: implemented, 2026-12-10. Target: next minor release. User guide: [request-credentials.md](../request-credentials.md).

## Problem

In v0.1.0 one server instance serves one mailbox whose credentials live in the
server configuration. Companies on shared IMAP hosting want to manage mailboxes
where their automations live (n8n credentials, gateway configuration) and to
change a password in one place, without editing files on the server.

## Decision

Add an opt-in credentials source:

- `IMAP_CREDENTIALS_SOURCE=config` (default): unchanged v0.1 behavior.
- `IMAP_CREDENTIALS_SOURCE=request`: every `/mcp` request carries the mailbox
  in HTTP headers. One instance serves any number of mailboxes, one per request.

The bearer token (`MCP_AUTH_TOKEN`) stays mandatory in both modes. Headers are
set by the operator in the client or gateway configuration (an n8n credential,
an agentgateway route), never by the model: tool arguments never accept
credentials.

### Headers

| Header                   | Required | Notes                                                                      |
| ------------------------ | -------- | -------------------------------------------------------------------------- |
| `X-IMAP-Host`            | yes      | Must match `IMAP_ALLOWED_HOSTS`.                                           |
| `X-IMAP-User`            | yes      | Login.                                                                     |
| `X-IMAP-Password`        | one of   | Printable ASCII.                                                           |
| `X-IMAP-Password-Base64` | one of   | UTF-8 password, base64. For non-ASCII passwords.                           |
| `X-IMAP-Port`            | no       | Default 993 (implicit) or 143 (starttls). Must be in `IMAP_ALLOWED_PORTS`. |
| `X-IMAP-TLS-Mode`        | no       | `implicit` (default) or `starttls`.                                        |
| `X-IMAP-Drafts-Folder`   | no       | Same rules as `IMAP_DRAFTS_FOLDER`, ASCII only (HTTP header value).        |
| `X-Mail-From-Name`       | no       | Display name of drafts.                                                    |

The sender address of drafts is the login; drafts mode needs a login that is
an email address. `MAIL_FROM_ADDRESS` and `MAIL_SENDER_ALIASES` don't apply.

### Server-side limits that the request can't change

Access mode, folder allowlist, tool allowlist, every size/rate/time limit, TLS
verification and the private CA stay server configuration.

### Network safety (SSRF)

The server must not become a way to reach arbitrary hosts:

- `IMAP_ALLOWED_HOSTS` is required in request mode: exact host names or
  `*.example.com` suffix patterns (a lone `*` is rejected).
- `IMAP_ALLOWED_PORTS`, default `993,143`.
- The host name is resolved once, inside the request limits; loopback,
  private, link-local, CGNAT, multicast, documentation, reserved and
  unspecified addresses and IPv6 translation/tunnel prefixes are rejected unless
  `IMAP_ALLOW_PRIVATE_ADDRESSES=true`. The connection goes to the checked
  address, with the host name used for SNI and certificate verification, so a
  second DNS answer can't redirect it.

### Per-mailbox state

- Draft rate limit: per mailbox (hash of host, port and login), bounded map.
- Idempotency key hash: bound to the mailbox, as today to the configured user.
- Nothing about the mailbox is stored after the request. Logs carry a short
  `account` id keyed with a random per-process secret for correlation, never host, login or password.

### Other behavior

- `/ready` in request mode reports only that the process accepts requests; it
  can't log in without a mailbox.
- Missing or invalid credential headers: HTTP 400 with a JSON-RPC error that
  names the header, never its value.
- stdio transport: request mode isn't available (startup error).

## Risks (documented in the threat model)

- **Exfiltration through the client.** Anyone who can use the n8n credential
  in a workflow can attach it to an HTTP Request node and send the password
  anywhere. Restrict who can use the credential; prefer `config` mode for
  sensitive mailboxes.
- **Wider reach of a stolen MCP token.** With request mode a token plus any
  mailbox password works against every allowed host.
- **Passwords cross the network on every request.** Use TLS between client
  and server (same host, Docker network or HTTPS).

## Tests

Unit: header parsing, base64 password, host and port allowlists, address
classification. Integration (Dovecot): two mailboxes through one instance,
missing and invalid headers, disallowed host and port, private address
rejection, drafts From equal to the login, per-mailbox rate limit and
idempotency, no credentials in logs or errors.

# Architecture

This document describes how imap-mcp is built and why, as of v0.1.0. It is for
contributors and for operators who want to understand the behavior behind the
configuration. Setup and usage are in the [README](../README.md).

## Goal

A small, self-hosted MCP server that gives AI agents controlled access to one
existing IMAP mailbox: list, search and read messages, and optionally save
drafts. It never sends mail. IMAP credentials stay on the server.

## Scope of v0.1.0

In scope:

- Read tools: `mail_list_folders`, `mail_list_recent`, `mail_search`,
  `mail_read`, `mail_count_unread`.
- Draft tools (only in `MAIL_ACCESS_MODE=drafts`): `mail_create_draft`,
  `mail_reply_draft`.
- Streamable HTTP transport (stateless, JSON responses) at `/mcp` with a
  mandatory bearer token. Optional stdio transport (`--stdio`).
- `/health` (liveness) and `/ready` (cached IMAP login check).
- One mailbox per process/container in config mode; any number in request mode.
- Docker image (amd64 + arm64), Compose files, CI and release workflows.

Out of scope (see README "Roadmap"): sending mail, SMTP, attachments download,
editing drafts, flag changes, OAuth2 for IMAP, multi-account, local indexing,
an OAuth provider for MCP clients.

## Architecture

```
MCP client ──HTTP/stdio──▶ transport layer ──▶ McpServer (tools)
                             │ host/origin/auth      │
                             │                       ▼
                             │                  limiter (concurrency + queue + timeout)
                             │                       ▼
                             │                  mail services ──▶ ImapFlow ──TLS──▶ IMAP server
```

Source layout (`src/`):

| Module            | Responsibility                                                                      |
| ----------------- | ----------------------------------------------------------------------------------- |
| `index.ts`        | Entry point: config, transport selection, signals, shutdown.                        |
| `config.ts`       | Env + `*_FILE` secrets, validation, defaults. Never prints secret values.           |
| `logger.ts`       | JSON lines on stderr, allowlisted fields only.                                      |
| `errors.ts`       | `ToolError` with stable codes and safe messages.                                    |
| `limiter.ts`      | Semaphore with bounded queue and per-operation deadline.                            |
| `ratelimit.ts`    | Sliding-window limit for draft creation.                                            |
| `imap/session.ts` | One short-lived ImapFlow connection per operation; forced close on timeout.         |
| `imap/mailbox.ts` | Mailbox from configuration or request headers; host allowlist and address checks.   |
| `imap/folders.ts` | LIST, allowlist resolution, Drafts detection.                                       |
| `mail/cursor.ts`  | Opaque pagination cursors bound to folder + UIDVALIDITY + query.                    |
| `mail/summary.ts` | Envelope/BODYSTRUCTURE → message summary.                                           |
| `mail/reader.ts`  | List/search/read/count services.                                                    |
| `mail/parse.ts`   | Bounded MIME parsing and text extraction (postal-mime).                             |
| `mail/address.ts` | Address validation and normalization.                                               |
| `mail/compose.ts` | Draft and reply MIME building (MailComposer).                                       |
| `mail/drafts.ts`  | APPEND with idempotency.                                                            |
| `mcp/server.ts`   | Tool registration per access mode and tool allowlist.                               |
| `http.ts`         | Express app: host validation, origin validation, auth, `/mcp`, `/health`, `/ready`. |

## Key decisions

1. **Connection per operation, no pool.** Each tool call opens one IMAP
   connection, does its work and logs out. This is the simplest strategy that
   releases folder locks and sockets reliably. Concurrency is capped by
   `MAX_CONCURRENT_REQUESTS` (default 3), which also caps parallel IMAP
   connections. Pooling can be added later if measurements justify it.
2. **Every mailbox is opened read-only (EXAMINE)**, in both modes. Draft
   creation uses APPEND, which needs no selected mailbox. Reading uses
   `BODY.PEEK`, so `\Seen` never changes.
3. **Message identity = folder + UID + UIDVALIDITY.** `mail_read` and
   `mail_reply_draft` require all three and fail with `UIDVALIDITY_MISMATCH`
   or `MESSAGE_NOT_FOUND` instead of guessing. Sequence numbers are never
   exposed.
4. **Folder access is resolved against the server's LIST output.** The
   agent-supplied path must equal a listed path exactly. Only `INBOX` is
   case-insensitive (RFC 3501), with ASCII-only folding. No Unicode
   normalization is applied, so two names that differ only in normalization
   stay two different folders. The resolved path must then be in
   `IMAP_ALLOWED_FOLDERS`. Wildcards and control characters are rejected.
5. **Drafts folder**: `IMAP_DRAFTS_FOLDER` if set (must exist), else the folder
   the server flags `\Drafts` via SPECIAL-USE. Name guessing is not used. The
   server never creates folders and never falls back to INBOX. Write access to
   Drafts does not imply read access; reading still needs the allowlist.
6. **Size limits before memory.** ImapFlow `maxLiteralSize` is set from
   `MAX_MESSAGE_BYTES`, so an oversized literal fails the connection instead of
   being buffered. `mail_read` checks RFC822.SIZE first and fetches at most
   `MAX_MESSAGE_BYTES` with a partial fetch; the result is marked truncated.
7. **Idempotency without a database.** When `idempotency_key` is given, the
   Message-ID is derived from it (`<imapmcp.{keyhash}.{requesthash}@{domain}>`).
   Before anything else (for replies, before the source message is loaded) the
   server searches the drafts folder for that key. A match with the same
   request hash returns the existing draft (`status: "already_exists"`); a
   different request hash returns `IDEMPOTENCY_CONFLICT`. A refused search
   fails the call instead of being read as "not found". This survives restarts
   because the mailbox is the store. APPEND is never retried automatically; an
   interrupted APPEND returns `AMBIGUOUS_RESULT`. Limits: there is no
   exactly-once guarantee. A draft the user deleted is created again; a retry
   sent while the server is still committing an interrupted APPEND, or two
   server instances writing to the same mailbox at the same moment, can each
   miss the other's draft. Run one instance per mailbox, and wait before
   retrying an ambiguous result.
8. **Stateless Streamable HTTP with JSON responses.** No session state, so any
   replica can serve any request. GET/DELETE on `/mcp` return 405.
9. **Security is enforced in code, not in MCP annotations.** In `readonly`
   mode draft tools are not registered and the draft service refuses to run.
10. **Untrusted content marking.** Message text is returned in a dedicated
    field and wrapped with explicit `untrusted` metadata; tool descriptions
    warn about indirect prompt injection.

11. **Mailbox per request (optional).** `IMAP_CREDENTIALS_SOURCE=request` builds
    the mailbox from `X-IMAP-*` headers on each request (`imap/mailbox.ts`),
    after host, port, and address checks. Services receive the mailbox as a
    parameter; nothing about it outlives the request. Details and risks:
    [request-credentials.md](request-credentials.md) and
    [specs/2026-12-10-request-credentials.md](specs/2026-12-10-request-credentials.md).

## Error codes

`INVALID_ARGUMENT`, `FOLDER_NOT_ALLOWED`, `FOLDER_NOT_FOUND`,
`MESSAGE_NOT_FOUND`, `UIDVALIDITY_MISMATCH`, `CURSOR_INVALID`,
`DRAFTS_FOLDER_UNAVAILABLE`, `DRAFTS_DISABLED`, `RATE_LIMITED`, `BUSY`,
`TIMEOUT`, `IMAP_AUTH_FAILED`, `IMAP_UNAVAILABLE`, `IMAP_HOST_NOT_ALLOWED`, `IMAP_ERROR`,
`AMBIGUOUS_RESULT`, `IDEMPOTENCY_CONFLICT`, `RESPONSE_TOO_LARGE`, `INTERNAL`.

## Known compatibility risks

- IMAP SEARCH semantics differ by server (substring vs word match, charset
  support, whether BODY searches HTML parts). Documented in `docs/search.md`.
- Servers without UIDPLUS return no APPENDUID; the draft result then has no
  UID (`uid: null`).
- Servers without SPECIAL-USE need `IMAP_DRAFTS_FOLDER`.
- Gmail labels and Exchange/Outlook IMAP quirks are untested in v0.1.0.
- A server that lists folder names in a different Unicode normalization than
  the administrator typed needs the exact listed spelling in
  `IMAP_ALLOWED_FOLDERS` (use `mail_list_folders` with `*` to see it).
- Output schemas use JSON Schema `type` arrays for nullable fields (for example
  `["string", "null"]`). This is valid JSON Schema; MCP Inspector's strict mode
  flags it as less portable to single-type dialects. Input schemas don't use it.

## Dependencies

| Package                     | Version | Why                                                                                                |
| --------------------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `@modelcontextprotocol/sdk` | 1.32.2  | Official MCP server, Streamable HTTP and stdio transports, schema handling.                        |
| `imapflow`                  | 2.12.2  | IMAP client: TLS, STARTTLS policy, SEARCH, FETCH with PEEK, APPEND, size limits.                   |
| `postal-mime`               | 4.2.1   | MIME parsing with built-in limits on nesting, headers, and parts.                                  |
| `nodemailer`                | 10.6.4  | `MailComposer` only, to build draft MIME. No transport is used.                                    |
| `zod`                       | 4.6.7   | Tool input and output schemas, as used by the MCP SDK.                                             |
| `express`                   | 5.3.0   | HTTP server. Already a dependency of the MCP SDK; declared directly because the server imports it. |

All are MIT or MIT-0 licensed. Versions are pinned exactly and locked in
`package-lock.json`.

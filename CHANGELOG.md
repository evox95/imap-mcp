# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0] - 2026-12-11

### Added

- Request mode (`IMAP_CREDENTIALS_SOURCE=request`): one instance serves many mailboxes, with the mailbox sent in `X-IMAP-*` headers by n8n (Multiple Headers Auth) or agentgateway (`requestHeaderModifier`). Protected by `IMAP_ALLOWED_HOSTS`, `IMAP_ALLOWED_PORTS`, and refusal of private addresses. Default behavior is unchanged.
- Logs carry a short `account` id per mailbox.

### Changed

- The draft rate limit counts per mailbox.

### Upgrade notes

- No configuration changes are needed: config mode (the default) works as in 0.1.0, including draft idempotency keys and pagination cursors.

## [0.1.0] - 2026-12-08

First public release.

### Added

- MCP tools `mail_list_folders`, `mail_list_recent`, `mail_search`, `mail_read`, and `mail_count_unread`.
- `drafts` access mode with `mail_create_draft` and `mail_reply_draft`: plain-text drafts appended to the drafts folder, with fixed sender, reply threading headers, reply-all recipient handling, and restart-safe idempotency keys. No sending.
- Streamable HTTP transport (stateless, JSON responses) with bearer-token authentication, Origin and Host validation, and `/health` and `/ready` endpoints. Optional stdio transport.
- Folder and tool allowlists, IMAPS and mandatory STARTTLS with certificate verification, private CA support.
- Limits for concurrency, queue length, timeouts, message size, body length, response size, result count, draft rate, and draft recipients.
- Structured JSON logs without message content or secrets.
- Docker image for `linux/amd64` and `linux/arm64`, Compose files, n8n example workflows, agentgateway and Caddy examples.
- CI with lint, type checks, unit, IMAP integration, MCP, and Docker end-to-end tests, dependency audit, image scan, and secret scan. Release workflow with SBOM and build provenance.

[Unreleased]: https://github.com/evox95/imap-mcp/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/evox95/imap-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/evox95/imap-mcp/releases/tag/v0.1.0

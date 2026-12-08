# Contributing

Thanks for helping improve imap-mcp. Bug reports, compatibility reports for other IMAP servers and MCP clients, documentation fixes, and pull requests are welcome.

## Ground rules

- Security issues go through [SECURITY.md](SECURITY.md), not public issues.
- Never use a real mailbox, real addresses, or real credentials in issues, tests, fixtures, or examples. Use `example.test`, `example.org`, or `example.com`.
- Keep the scope of v0.x in mind: no sending, no message modification. Larger features start with an issue to agree on the design.
- Keep dependencies minimal. A new runtime dependency needs a clear reason in the pull request.

## Development setup

Requirements: Node.js 26 (see `.nvmrc`), Docker with Compose, and OpenSSL.

```sh
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test                      # unit tests
npm run build
```

Integration and end-to-end tests use a throwaway Dovecot server with synthetic messages:

```sh
./test/dovecot/gen-certs.sh   # test CA and certificates, git-ignored
docker compose -f test/dovecot/docker-compose.yml up -d --wait
npm run test:integration      # IMAP, MCP protocol, drafts, stability
./test/e2e/docker-e2e.sh      # builds the image and tests it with real MCP clients
docker compose -f test/dovecot/docker-compose.yml down
```

The test Dovecot accepts any user name with the password `test-password`; each test file uses a fresh random user, so tests don't share state.

## Tests

Tests must check real behavior: the IMAP state after an operation, the stored MIME, the HTTP status, not just that a function was called. A bug fix comes with a test that fails without it.

## Pull requests

- One topic per pull request, with a short description of the problem and the change.
- CI must pass: lint, format, typecheck, unit, integration, end-to-end, image scan, and secret scan.
- Update the README or `docs/` when behavior or configuration changes, and add an entry under `Unreleased` in [CHANGELOG.md](CHANGELOG.md).
- Commit messages: imperative mood, for example `Add STARTTLS timeout to readiness check`.

## Releases

Maintainers release by updating `version` in `package.json` and `CHANGELOG.md`, then pushing a `vX.Y.Z` tag. The release workflow runs all tests, publishes the multi-architecture image to GHCR with an SBOM and provenance attestation, and creates the GitHub release. See [docs/publishing.md](docs/publishing.md).

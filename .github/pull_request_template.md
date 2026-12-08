## What and why

<!-- The problem and the change, in a few sentences. Link the issue. -->

## How it was tested

<!-- Commands run and results. Integration tests need the test Dovecot (see CONTRIBUTING.md). -->

## Checklist

- [ ] Tests cover the change and check real behavior.
- [ ] `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm test` pass.
- [ ] Integration tests pass (`npm run test:integration`) if IMAP or MCP behavior changed.
- [ ] Docs and `CHANGELOG.md` (Unreleased) updated if behavior or configuration changed.
- [ ] No real mailbox data, addresses, or secrets in code, tests, or examples.
- [ ] The change doesn't add sending, deleting, or modifying messages.

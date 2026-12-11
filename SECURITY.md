# Security policy

## Supported versions

Security fixes are released for the latest minor version. During the 0.x series that is the newest `0.y` release.

| Version | Supported |
| ------- | --------- |
| 0.2.x   | Yes       |
| 0.1.x   | No        |

## Reporting a vulnerability

Don't open a public issue for a security problem.

Report it privately through GitHub: open the repository's **Security** tab and select **Report a vulnerability**. Include:

- the affected version or commit;
- a description of the issue and its impact;
- steps to reproduce, ideally against the test Dovecot setup in `test/dovecot`, never against a real mailbox;
- any suggested fix.

You can expect an acknowledgement within 5 business days. We'll agree on a disclosure date with you, normally within 90 days, and credit you in the release notes unless you prefer otherwise.

## Scope

In scope: the imap-mcp server, its Docker image, and the example configurations in this repository.

Out of scope: vulnerabilities in IMAP servers, MCP clients, gateways, or model providers, and prompt injection that doesn't bypass a control imap-mcp claims to enforce. Indirect prompt injection is a known, documented risk; see [docs/threat-model.md](docs/threat-model.md).

## Security model

The security model, the controls, and the remaining risks are described in [docs/threat-model.md](docs/threat-model.md) and in the [README](README.md#security).

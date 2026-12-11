# Publishing checklist

Steps for the maintainers to publish the repository, the container image, and the registry entry. Nothing in this repository publishes automatically except the release workflow, which runs only when a maintainer pushes a version tag.

## 1. Before the first push

1. Run the full local check:

   ```sh
   npm ci && npm run lint && npm run format:check && npm run typecheck && npm test
   ./test/dovecot/gen-certs.sh && docker compose -f test/dovecot/docker-compose.yml up -d --wait
   npm run test:integration && ./test/e2e/docker-e2e.sh
   ```

2. Scan the working tree and the whole Git history for secrets:

   ```sh
   docker run --rm -v "$PWD:/repo" -w /repo ghcr.io/gitleaks/gitleaks:v8.30.1 git --redact --verbose /repo
   docker run --rm -v "$PWD:/repo" -w /repo ghcr.io/gitleaks/gitleaks:v8.30.1 dir --redact --verbose /repo
   ```

3. Confirm that no file contains real mailbox data, customer names, internal host names, or private addresses. The test certificates in `test/dovecot/certs/` are generated locally and git-ignored.

## 2. GitHub repository

Create `evox95/imap-mcp` as a public repository and push `main`.

- **Description:** Self-hosted MCP server that lets AI agents search and read an IMAP mailbox and save drafts, without sending email or exposing credentials.
- **Website:** https://bestcoding.net
- **Topics:** `imap`, `mcp`, `model-context-protocol`, `mcp-server`, `ai-agents`, `n8n`, `email-automation`, `claude-code`, `codex`, `self-hosted`, `email-drafts`, `typescript`, `docker`

Repository settings:

- Enable **Private vulnerability reporting** (Settings → Security).
- Enable **Dependabot alerts** and **Dependabot security updates**. Dependency review in pull requests needs the dependency graph, which is on for public repositories.
- Protect `main`: require pull requests and the CI checks.
- Settings → Actions → General: set workflow permissions to **Read repository contents**, and require approval for workflows from first-time contributors.
- Create an environment named `release` (used by the release job) with required reviewers, so every publish needs a manual approval.
- Add a tag ruleset for `v*` that allows only maintainers to create tags. The release workflow also refuses tags that aren't on `main`.

## 3. First release (v0.1.0)

1. Check that `package.json` has `"version": "0.1.0"` and that `CHANGELOG.md` has the `0.1.0` section.
2. Tag and push:

   ```sh
   git tag -a v0.1.0 -m "v0.1.0"
   git push origin v0.1.0
   ```

3. The release workflow runs all tests, builds `linux/amd64` and `linux/arm64`, pushes the image by digest only, scans both platforms, attaches an SBOM and a build provenance attestation, and only then tags it as `:0.1.0` and `:0.1`. Finally it creates the GitHub release with the changelog section and the SPDX SBOM file.
4. On GitHub, open the package `imap-mcp` → **Package settings**, set visibility to **Public**, and link it to the repository.
5. Verify the published image:

   ```sh
   docker pull ghcr.io/evox95/imap-mcp:0.1.0
   gh attestation verify oci://ghcr.io/evox95/imap-mcp:0.1.0 --owner evox95
   ```

The release workflow hasn't run yet; the first run is its test. If the SBOM export step fails, the image is already pushed: fix the step and create the GitHub release manually.

## Later releases

1. Update `version` in `package.json` (`npm version X.Y.Z --no-git-tag-version`), the `CHANGELOG.md` section, and `version` plus the image tag in `server.json`. Update image tags in `compose.yaml` and the examples.
2. Commit, push `main`, wait for CI, then tag `vX.Y.Z` and push the tag.
3. After the release workflow passes, publish the registry entry again: `mcp-publisher publish server.json`.

## 4. Official MCP Registry

The registry is in preview. `server.json` in the repository root describes the OCI package, and the image carries the matching label `io.modelcontextprotocol.server.name="io.github.evox95/imap-mcp"`. The registry lists the image with the stdio transport, because a remote entry must be publicly reachable and imap-mcp is self-hosted.

```sh
mcp-publisher login github     # authenticate as evox95
mcp-publisher validate server.json
mcp-publisher publish server.json
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.evox95/imap-mcp"
```

GitHub login grants the `io.github.evox95/*` namespace only. Publishing under an organization namespace isn't supported by `mcp-publisher login github` at the time of writing.

## 5. Optional channels

- **n8n:** the workflows in `examples/n8n` can be submitted to the n8n workflow library after you've run them in your own n8n with a real model credential.
- **MCP directories:** submit the repository to community lists of MCP servers after the release is public.
- **npm:** not planned for v0.1.0. The package name `imap-mcp` is taken on npm; `@bestcoding/imap-mcp` was free when checked on 2026-12-08, but the `@bestcoding` scope must be created and owned first.

## Release announcement (draft)

> **imap-mcp 0.1.0** is a small, self-hosted MCP server that gives AI agents controlled access to one IMAP mailbox. Agents can list, search, and read mail, and, if you enable it, save drafts for a person to review. It never sends email, never changes existing messages, and never shows the IMAP credentials to the agent. It runs as a hardened Docker container and works with n8n, Claude Code, OpenAI Codex, agentgateway, and other MCP clients. MIT licensed. Feedback on other IMAP servers and clients is welcome.

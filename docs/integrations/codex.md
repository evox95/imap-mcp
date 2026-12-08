# OpenAI Codex

Connect the Codex CLI to a running imap-mcp over Streamable HTTP.

**Verification status:** with Codex CLI 0.170.0, the commands below were run and Codex stored and listed the server correctly (`codex mcp list` shows `Auth: Bearer token`). A model-driven tool call through Codex wasn't run for v0.1.0. The syntax follows the [Codex MCP documentation](https://developers.openai.com/codex/mcp).

## Direct connection

Codex reads the bearer token from an environment variable you name:

```sh
export IMAP_MCP_TOKEN="$(cat secrets/mcp_auth_token)"
codex mcp add imap --url http://127.0.0.1:3005/mcp --bearer-token-env-var IMAP_MCP_TOKEN
codex mcp list
```

This writes the following to `~/.codex/config.toml`. You can also add it by hand:

```toml
[mcp_servers.imap]
url = "http://127.0.0.1:3005/mcp"
bearer_token_env_var = "IMAP_MCP_TOKEN"
# Optional: expose only some tools, and ask before any tool that isn't read-only.
enabled_tools = ["mail_list_folders", "mail_list_recent", "mail_search", "mail_read", "mail_count_unread"]
default_tools_approval_mode = "writes"
```

`default_tools_approval_mode = "writes"` prompts for tools that aren't marked read-only. imap-mcp marks the read tools with `readOnlyHint: true` and the draft tools with `readOnlyHint: false`. Treat this as a convenience: the server enforces the access mode regardless of the client.

## Through agentgateway

Use the gateway route as `url` and put the gateway client key in the environment variable, for example `url = "http://127.0.0.1:3000/readonly/mcp"`. See [agentgateway.md](agentgateway.md).

## stdio

```toml
[mcp_servers.imap]
command = "docker"
args = ["run", "-i", "--rm", "--read-only", "--cap-drop", "ALL",
        "-e", "IMAP_HOST", "-e", "IMAP_USER", "-e", "IMAP_PASSWORD",
        "ghcr.io/evox95/imap-mcp:0.1.0", "--stdio"]
env_vars = ["IMAP_HOST", "IMAP_USER", "IMAP_PASSWORD"]
```

`env_vars` forwards the named variables from your environment. Anyone who can start Codex with these variables can read the mailbox.

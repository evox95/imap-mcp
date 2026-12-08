# Claude Code

Connect Claude Code to a running imap-mcp over Streamable HTTP. Tested with Claude Code 2.1.282 and imap-mcp 0.1.0.

## Direct connection

Keep the token in an environment variable rather than in a config file. Use your own variable name: Claude Code doesn't expand some credential-like names (for example `NPM_TOKEN`) in remote server headers.

```sh
export IMAP_MCP_TOKEN="$(cat secrets/mcp_auth_token)"
```

Add the server for your user:

```sh
claude mcp add --transport http --scope user imap http://127.0.0.1:3005/mcp \
  --header 'Authorization: Bearer ${IMAP_MCP_TOKEN}'
```

The single quotes keep the shell from expanding `${IMAP_MCP_TOKEN}`, so the stored configuration holds the reference, not the token.

To share the setup with a project, put it in `.mcp.json` instead. Claude Code expands `${VAR}` in `url` and `headers`:

```json
{
  "mcpServers": {
    "imap": {
      "type": "http",
      "url": "http://127.0.0.1:3005/mcp",
      "headers": { "Authorization": "Bearer ${IMAP_MCP_TOKEN}" }
    }
  }
}
```

## Check the connection

```sh
claude mcp get imap
```

Then ask Claude Code to call a tool, for example: "Use the imap server to count unread messages in INBOX." Claude Code asks for permission before each tool call unless you allow the tools. To allow only read tools, add them to your permissions, for example `mcp__imap__mail_list_recent` and `mcp__imap__mail_read`.

The following one-off command was used to verify this guide. It loads the server from a file without changing any saved configuration:

```sh
claude -p --mcp-config imap.mcp.json --strict-mcp-config \
  --allowedTools "mcp__imap__mail_count_unread,mcp__imap__mail_list_recent" \
  "Call mail_count_unread for INBOX, then mail_list_recent with limit 2."
```

## Through agentgateway

Point the URL at the gateway route and use the gateway's client key instead of the imap-mcp token, for example `http://127.0.0.1:3000/readonly/mcp`. The agent then never sees the imap-mcp token. See [agentgateway.md](agentgateway.md).

## stdio

To let Claude Code start the server itself, use the container in stdio mode. Anyone who can run this command can read the mailbox.

```sh
claude mcp add --env IMAP_HOST=imap.example.com --env IMAP_USER=assistant@example.com \
  --env IMAP_PASSWORD_FILE=/run/secrets/imap_password --transport stdio imap -- \
  docker run -i --rm --read-only --cap-drop ALL \
  -e IMAP_HOST -e IMAP_USER -e IMAP_PASSWORD_FILE \
  -v "$HOME/.config/imap-mcp/imap_password:/run/secrets/imap_password:ro" \
  ghcr.io/evox95/imap-mcp:0.1.0 --stdio
```

The stdio form follows the documented `claude mcp add` syntax; it wasn't run as part of the v0.1.0 tests.

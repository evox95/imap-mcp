# MCP Inspector

[MCP Inspector](https://github.com/modelcontextprotocol/inspector) is the reference client for testing MCP servers. Its CLI mode is the quickest way to check a deployment. Tested with Inspector 2.18.0, which requires Node.js 22.23.4, 24.22.1, or 26.12.1 or later.

List the tools:

```sh
export IMAP_MCP_TOKEN="$(cat secrets/mcp_auth_token)"
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:3005/mcp --transport http \
  --header "Authorization: Bearer $IMAP_MCP_TOKEN" --method tools/list
```

Read the newest messages:

```sh
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:3005/mcp --transport http \
  --header "Authorization: Bearer $IMAP_MCP_TOKEN" \
  --method tools/call --tool-name mail_list_recent --tool-arg limit=5
```

Read one message, using `uid` and `uidvalidity` from the previous result:

```sh
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:3005/mcp --transport http \
  --header "Authorization: Bearer $IMAP_MCP_TOKEN" \
  --method tools/call --tool-name mail_read \
  --tool-args-json '{"folder":"INBOX","uid":42,"uidvalidity":"1700000000"}'
```

imap-mcp 0.1.0 speaks protocol version 2025-11-25. Keep Inspector's default `--protocol-era legacy`; `modern` requires the 2026-07-28 protocol.

Inspector's `--strict` option reports warnings about nullable fields in the output schemas (`"type": ["string", "null"]`). They are valid JSON Schema and don't affect tool calls.

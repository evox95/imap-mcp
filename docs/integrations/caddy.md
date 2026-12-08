# Caddy reverse proxy

Use a reverse proxy when an MCP client on another machine must reach imap-mcp. The proxy adds TLS and an IP allowlist; imap-mcp still requires its bearer token.

The example [Caddyfile](../../examples/caddy/Caddyfile) does the following:

- serves `https://mcp.example.com` with an automatic certificate;
- answers 403 to clients outside the listed networks;
- forwards only `/mcp` to `imap-mcp:3005` and answers 404 for any other path;
- removes request headers from Caddy's access log, because they contain the bearer token.

The Caddyfile passes `caddy validate` with Caddy 2. Forwarding to imap-mcp wasn't tested end to end.

Set `MCP_ALLOWED_HOSTS=mcp.example.com` on imap-mcp, because Caddy forwards the original `Host` header. If you also expose `/health` through the proxy, add a separate `handle /health` block.

Don't use the proxy as a replacement for the bearer token. Keep both.

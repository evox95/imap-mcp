# Mailbox credentials from n8n or a gateway

By default, imap-mcp serves one mailbox whose password is stored on the server (`IMAP_CREDENTIALS_SOURCE=config`). In **request mode**, one instance serves many mailboxes instead. The client sends each mailbox's connection details in HTTP headers, and you manage them where your automations already live: an n8n credential, or an agentgateway route. A password change is then one edit in that place, with no files to change on the server.

The headers are set by whoever configures the client or gateway. Tool arguments never accept credentials, so the AI model never sees the password.

## When to use it

|                             | `config` (default)               | `request`                                                      |
| --------------------------- | -------------------------------- | -------------------------------------------------------------- |
| Mailboxes per instance      | One                              | Any number                                                     |
| Where the password lives    | Secret file on the imap-mcp host | n8n credential or gateway configuration                        |
| Change a password           | Edit the secret, restart         | Edit the credential                                            |
| Who can use the password    | Only imap-mcp                    | Anyone who can use the credential in the client (see Risks)    |
| Reach of a stolen MCP token | One mailbox                      | Every allowed host, for anyone who also has a mailbox password |

Choose `config` for sensitive mailboxes and when few people manage them. Choose `request` when many mailboxes on shared IMAP hosting are managed from n8n.

## Server configuration

```yaml
services:
  imap-mcp:
    # Request mode is in releases after 0.1.0; see CHANGELOG.md.
    image: ghcr.io/evox95/imap-mcp:<version>
    environment:
      IMAP_CREDENTIALS_SOURCE: request
      # Hosts a request may name: exact names or *.domain patterns. Required.
      IMAP_ALLOWED_HOSTS: '*.home.pl,imap.example.com'
      # IMAP_ALLOWED_PORTS: "993,143"              # default
      # IMAP_ALLOW_PRIVATE_ADDRESSES: "false"       # default; see Network safety
      MCP_AUTH_TOKEN_FILE: /run/secrets/mcp_auth_token
      MAIL_ACCESS_MODE: drafts
      IMAP_ALLOWED_FOLDERS: INBOX
```

[examples/docker/compose.request.yaml](../examples/docker/compose.request.yaml) is a complete file.

Request mode can't be combined with a configured mailbox: `IMAP_HOST`, `IMAP_USER`, `IMAP_PASSWORD`, `IMAP_PORT`, `IMAP_TLS_SERVERNAME`, `MAIL_FROM_ADDRESS`, and `MAIL_SENDER_ALIASES` must not be set. `IMAP_TLS_MODE` sets the default for requests that don't send `X-IMAP-TLS-Mode`. It doesn't work with `--stdio`. Everything else stays server-side and applies to every mailbox: the access mode, folder and tool allowlists, limits, TLS verification, and `IMAP_TLS_CA_FILE`. The draft rate limit counts per mailbox.

## Headers

| Header                   | Required       | Value                                                                                                  |
| ------------------------ | -------------- | ------------------------------------------------------------------------------------------------------ |
| `Authorization`          | yes            | `Bearer <MCP_AUTH_TOKEN>`, as in config mode.                                                          |
| `X-IMAP-Host`            | yes            | IMAP server host name. Must match `IMAP_ALLOWED_HOSTS`.                                                |
| `X-IMAP-User`            | yes            | Login. For drafts, it must be an email address: it becomes the sender.                                 |
| `X-IMAP-Password`        | one of the two | Password, printable ASCII.                                                                             |
| `X-IMAP-Password-Base64` | one of the two | Password as UTF-8, base64-encoded. Use this for passwords with non-ASCII characters.                   |
| `X-IMAP-Port`            | no             | Default 993, or 143 with STARTTLS. Must be in `IMAP_ALLOWED_PORTS`.                                    |
| `X-IMAP-TLS-Mode`        | no             | `implicit` (default) or `starttls`.                                                                    |
| `X-IMAP-Drafts-Folder`   | no             | Drafts folder when the server doesn't flag one with SPECIAL-USE, for example `INBOX.Drafts` on cPanel. |
| `X-Mail-From-Name`       | no             | Display name of the draft sender.                                                                      |

Each header must be sent once; a repeated header is rejected. A missing or invalid header returns HTTP 400, and a host or port outside the allowlists returns 403. The error names the header, never its value. Every request needs the headers, including `tools/list`. Header values are ASCII, so a folder name with non-ASCII characters can't be sent in `X-IMAP-Drafts-Folder`; use `IMAP_DRAFTS_FOLDER` on the server for those.

## n8n

1. Create a credential of type **Multiple Headers Auth** with these entries:

   | Name              | Value                                         |
   | ----------------- | --------------------------------------------- |
   | `Authorization`   | `Bearer <contents of secrets/mcp_auth_token>` |
   | `X-IMAP-Host`     | `imap.example.com`                            |
   | `X-IMAP-User`     | `jan@firma.example`                           |
   | `X-IMAP-Password` | the mailbox password                          |

   n8n stores the values encrypted and shows them as password fields.

2. In the **MCP Client Tool** or **MCP Client** node, set **Authentication** to **Multiple Headers Auth** and select the credential. The endpoint and transport are the same as in [integrations/n8n.md](integrations/n8n.md).
3. Create one credential per mailbox. To change a password, edit the credential.

Tested with n8n 3.5.4 and the **MCP Client** node: two credentials for two mailboxes on one imap-mcp instance read their own mailboxes, and a draft was saved with the login as sender. A credential with only `Authorization` failed with "Header x-imap-host is required." The **MCP Client Tool** node (AI Agent) uses the same credential type but wasn't run. In JSON input mode, pass recipients as an array, for example `"to": ["jan@example.com"]`.

## agentgateway

Set the headers on the route with `requestHeaderModifier`, and keep secrets out of the file with environment variables, which agentgateway expands when it loads the configuration:

```yaml
routes:
  - name: sales-mailbox
    matches: [{ path: { exact: /sales/mcp } }]
    policies:
      apiKey: { mode: strict, keys: [{ keyHash: 'sha256:<hash of the client key>' }] }
      requestHeaderModifier:
        # Set or remove every mailbox header: a header the route doesn't mention
        # is passed through from the client unchanged.
        set:
          X-IMAP-Host: imap.example.com
          X-IMAP-Port: '993'
          X-IMAP-TLS-Mode: implicit
          X-IMAP-User: sales@firma.example
          X-IMAP-Password: $SALES_IMAP_PASSWORD
        remove:
          - X-IMAP-Password-Base64
          - X-IMAP-Drafts-Folder
          - X-Mail-From-Name
    backends:
      - mcp:
          targets:
            - name: imap
              mcp: { host: http://imap-mcp:3005/mcp }
              policies:
                backendAuth: { key: { value: { file: /run/secrets/imap_mcp_token } } }
```

**Important:** agentgateway forwards client headers that the route doesn't touch. In a test with v1.8.1, `set` replaced a client-sent `X-IMAP-Host`, `remove` dropped a client-sent `X-IMAP-Drafts-Folder`, and an `X-IMAP-Port` that the route didn't mention reached imap-mcp. List every `X-IMAP-*` and `X-Mail-*` header under `set` or `remove`, as above, so a client with the route key can't change the port, TLS mode, or drafts folder. If the mailbox needs a drafts folder or a sender name, `set` it instead of removing it.

Each route is then one mailbox, and agents only know their own route's client key. This route passed `agentgateway --validate-only` with v1.8.1, and was run end to end: an MCP client called the gateway with only its client key, and imap-mcp read the mailbox and saved a draft with the injected headers.

## Network safety

Without limits, a server that connects to whatever host a request names would let anyone with the MCP token reach any machine its network can reach. imap-mcp prevents this as follows:

- `IMAP_ALLOWED_HOSTS` is mandatory and can't be a lone `*`. `*.example.com` matches subdomains of `example.com`, not `example.com` itself.
- Only ports in `IMAP_ALLOWED_PORTS` are used. The default is 993 and 143.
- The host name is resolved once, preferring IPv4, inside the same concurrency, queue, and time limits as IMAP work. If any answer is a loopback, private, link-local, CGNAT, multicast, documentation, or reserved address, or an IPv6 translation or tunnel prefix (NAT64, 6to4, Teredo), the tool call fails with `IMAP_HOST_NOT_ALLOWED`. The connection then goes to the checked address. The certificate is still verified against the host name, so a second DNS answer can't redirect the connection.
- `IMAP_ALLOW_PRIVATE_ADDRESSES=true` turns the address check off. Use it only for a mail server on your own private network, and keep the host allowlist narrow.
- These checks don't replace network controls. Where you can, also limit the container's outbound traffic to your mail providers on ports 993 and 143, for example with a firewall rule or a Docker network policy.

## Risks

- **Anyone who can use the credential can read the password.** In n8n, a Multiple Headers Auth credential also works in the HTTP Request node, so a workflow editor could send it to their own server. Share mailbox credentials only with people who may know the password, or use `config` mode for those mailboxes.
- **Passwords cross the network on every request.** Keep imap-mcp on the same host or Docker network as the client, or use HTTPS. Make sure no proxy or gateway logs the `X-IMAP-Password` or `X-IMAP-Password-Base64` headers.
- **A stolen MCP token reaches further.** Together with any mailbox password, it works against every allowed host. Rotate the token if it leaks, and narrow `IMAP_ALLOWED_HOSTS`.
- imap-mcp doesn't store credentials and doesn't log them. Logs carry a short `account` id per mailbox. It is keyed with a random secret generated at startup, so it can't be matched against guessed logins, and it changes when the server restarts.
- Per-mailbox state (draft rate limits, the in-progress idempotency lock, pagination cursors) is keyed by that id, so mailboxes don't affect each other. When 10,000 mailboxes have created drafts within the hour, drafts for further mailboxes are refused until some become idle.

## Limits

- **Retries need the same mailbox route.** A draft's `idempotency_key` is looked up in the drafts folder of the mailbox the retry names. Retry with the same host, login, port, and drafts folder, which a gateway route pins for you.
- **One endpoint per mailbox.** If the same mailbox is reachable under two allowed host names or ports, each counts as a separate mailbox for the draft rate limit and the in-progress lock. Use one host name and port per mailbox.
- **Keep message references with their credential.** A `uid` and `uidvalidity` from one mailbox mean nothing in another. A workflow that lists messages with one credential and reads or replies with another can pick an unrelated message there.
- **Cursors last for one server run.** Pagination cursors in request mode are bound to the mailbox id, which changes on restart. After a restart, start a listing again without a cursor.
- **DNS waits count against the limits.** A lookup counts toward `REQUEST_TIMEOUT_MS`. Lookups that time out are capped at `MAX_CONCURRENT_REQUESTS` until they finish, so a stalled DNS server makes requests fail with `BUSY` instead of piling up.

`/ready` can't log in without a mailbox, so in request mode it only reports that the process accepts requests.

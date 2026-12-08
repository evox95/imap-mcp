import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  baseEnv,
  call,
  connectClient,
  INIT,
  rawPost,
  startServer,
  TOKEN,
  uniqueUser,
  type RunningServer,
} from './helpers.js';

const user = uniqueUser('proto');
let server: RunningServer;
const auth = { authorization: `Bearer ${TOKEN}` };

beforeAll(async () => {
  server = await startServer(baseEnv(user, { MCP_ALLOWED_ORIGINS: 'https://app.example.test' }));
});
afterAll(async () => {
  await server?.close();
});

describe('authentication', () => {
  it('rejects requests without a token', async () => {
    const r = await rawPost(server.url, INIT);
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('rejects a wrong token, a token prefix and other schemes', async () => {
    expect((await rawPost(server.url, INIT, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await rawPost(server.url, INIT, { authorization: `Bearer ${TOKEN.slice(0, -1)}` })).status).toBe(
      401,
    );
    expect((await rawPost(server.url, INIT, { authorization: `Bearer ${TOKEN}x` })).status).toBe(401);
    expect((await rawPost(server.url, INIT, { authorization: `Basic ${TOKEN}` })).status).toBe(401);
    expect((await rawPost(server.url, INIT, { authorization: TOKEN })).status).toBe(401);
  });

  it('accepts the correct token', async () => {
    const r = await rawPost(server.url, INIT, auth);
    expect(r.status).toBe(200);
    expect((r.json as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('imap-mcp');
  });

  it('authenticates every request, not only initialize', async () => {
    const r = await rawPost(server.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(r.status).toBe(401);
  });

  it('does not leak the token or IMAP details in errors or health checks', async () => {
    const r = await rawPost(server.url, INIT, { authorization: 'Bearer wrong' });
    expect(JSON.stringify(r.json)).not.toContain(TOKEN);
    const health = await (await fetch(server.url.replace('/mcp', '/health'))).text();
    expect(health).toBe('{"status":"ok"}');
    const ready = await fetch(server.url.replace('/mcp', '/ready'));
    const readyText = await ready.text();
    expect(ready.status).toBe(200);
    expect(readyText).toBe('{"status":"ready"}');
    expect(readyText).not.toContain(user);
  });
});

describe('transport security', () => {
  it('rejects a foreign Origin with 403 and accepts an allowed one', async () => {
    expect((await rawPost(server.url, INIT, { ...auth, origin: 'https://evil.example.org' })).status).toBe(
      403,
    );
    expect((await rawPost(server.url, INIT, { ...auth, origin: 'null' })).status).toBe(403);
    expect((await rawPost(server.url, INIT, { ...auth, origin: 'https://app.example.test' })).status).toBe(
      200,
    );
  });

  it('checks Origin before authentication (no token oracle for browsers)', async () => {
    expect((await rawPost(server.url, INIT, { origin: 'https://evil.example.org' })).status).toBe(403);
  });

  it('rejects foreign Host headers on a loopback bind (DNS rebinding)', async () => {
    // fetch() does not allow overriding Host; use node:http directly.
    const { request } = await import('node:http');
    const url = new URL(server.url);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: url.hostname,
          port: url.port,
          path: '/mcp',
          method: 'POST',
          headers: { host: 'rebind.example.org', 'content-type': 'application/json', ...auth },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(INIT));
    });
    expect(status).toBe(403);
  });

  it('answers GET and DELETE with 405 (stateless, no SSE stream)', async () => {
    const get = await fetch(server.url, { headers: { ...auth, accept: 'text/event-stream' } });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    const del = await fetch(server.url, { method: 'DELETE', headers: auth });
    expect(del.status).toBe(405);
  });

  it('rejects malformed JSON and oversized bodies', async () => {
    expect((await rawPost(server.url, '{not json', auth)).status).toBe(400);
    const big = { ...INIT, params: { ...INIT.params, pad: 'x'.repeat(3 * 1024 * 1024) } };
    expect((await rawPost(server.url, big, auth)).status).toBe(413);
  });

  it('issues no session id (stateless mode)', async () => {
    const r = await rawPost(server.url, INIT, auth);
    expect(r.headers.get('mcp-session-id')).toBeNull();
  });

  it('returns 404 for unknown paths', async () => {
    expect((await fetch(server.url.replace('/mcp', '/admin'))).status).toBe(404);
  });
});

describe('MCP protocol', () => {
  it('initializes, lists tools with schemas and annotations, and calls a tool', async () => {
    const client = await connectClient(server.url);
    try {
      expect(client.getServerVersion()?.name).toBe('imap-mcp');
      expect(client.getInstructions()).toContain('untrusted');
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(
        ['mail_count_unread', 'mail_list_folders', 'mail_list_recent', 'mail_read', 'mail_search'].sort(),
      );
      for (const t of tools) {
        expect(t.description!.length).toBeGreaterThan(40);
        expect(t.inputSchema.type).toBe('object');
        expect(t.outputSchema?.type).toBe('object');
        expect(t.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        });
      }
      const read = tools.find((t) => t.name === 'mail_read')!;
      expect(read.inputSchema.required?.sort()).toEqual(['folder', 'uid', 'uidvalidity']);
      expect(read.description).toMatch(/untrusted/i);
      const res = await call<{ unread: number }>(client, 'mail_count_unread', {});
      expect(res.unread).toBe(0);
    } finally {
      await client.close();
    }
  });

  it('returns a tool error for unknown tools and invalid arguments', async () => {
    const client = await connectClient(server.url);
    try {
      const unknown = await client.callTool({ name: 'mail_send', arguments: {} });
      expect(unknown.isError).toBe(true);
      const invalid = await client.callTool({ name: 'mail_search', arguments: { limit: 1000 } });
      expect(invalid.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('exposes no tool that can send, delete, move or flag messages', async () => {
    const client = await connectClient(server.url);
    try {
      const { tools } = await client.listTools();
      expect(tools.some((t) => /send|delete|move|flag|expunge|smtp/i.test(t.name))).toBe(false);
    } finally {
      await client.close();
    }
  });
});

describe('Host validation when listening on all interfaces', () => {
  const post = async (url: string, host: string) => {
    const { request } = await import('node:http');
    const u = new URL(url);
    return new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: u.hostname,
          port: u.port,
          path: '/mcp',
          method: 'POST',
          headers: {
            host,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...auth,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(INIT));
    });
  };

  it('fails closed without MCP_ALLOWED_HOSTS', async () => {
    const s = await startServer(baseEnv(user, { HOST: '0.0.0.0' }));
    try {
      expect(await post(s.url, 'imap-mcp:3005')).toBe(403);
      expect(await post(s.url, 'localhost:3005')).toBe(200);
      expect(s.logs.join('\n')).toContain('MCP_ALLOWED_HOSTS is not set');
    } finally {
      await s.close();
    }
  });

  it('accepts the configured host names', async () => {
    const s = await startServer(baseEnv(user, { HOST: '0.0.0.0', MCP_ALLOWED_HOSTS: 'imap-mcp' }));
    try {
      expect(await post(s.url, 'imap-mcp:3005')).toBe(200);
      expect(await post(s.url, 'evil.example.org')).toBe(403);
    } finally {
      await s.close();
    }
  });
});

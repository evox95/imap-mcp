import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ImapFlow } from 'imapflow';
import { App } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createHttpApp } from '../../src/http.js';
import { createSessionFactory, type ImapSessionFactory } from '../../src/imap/session.js';
import { createLogger } from '../../src/logger.js';
import type { Fixture } from '../fixtures/messages.js';

export const CERTS = fileURLToPath(new URL('../dovecot/certs/', import.meta.url));
export const PASSWORD = 'test-password';
export const TOKEN = 'test-token-' + 'x'.repeat(40);
export const IMAP_HOST = process.env.IMAP_TEST_HOST ?? 'localhost';
export const IMAPS_PORT = Number(process.env.IMAP_TEST_PORT ?? 31993);
export const IMAP_STARTTLS_PORT = Number(process.env.IMAP_TEST_STARTTLS_PORT ?? 31143);

/** A fresh, empty mailbox: the test Dovecot accepts any user name with the shared password. */
export function uniqueUser(prefix = 't'): string {
  return `${prefix}-${randomBytes(6).toString('hex')}@example.test`;
}

export function baseEnv(user: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    IMAP_HOST,
    IMAP_PORT: String(IMAPS_PORT),
    IMAP_TLS_MODE: 'implicit',
    IMAP_TLS_CA_FILE: `${CERTS}ca.crt`,
    IMAP_USER: user,
    IMAP_PASSWORD: PASSWORD,
    MCP_AUTH_TOKEN: TOKEN,
    MAX_MESSAGE_BYTES: String(256 * 1024),
    LOG_LEVEL: 'debug',
    ...extra,
  };
}

export async function rawImap(user: string): Promise<ImapFlow> {
  const client = new ImapFlow({
    host: IMAP_HOST,
    port: IMAPS_PORT,
    secure: true,
    auth: { user, pass: PASSWORD },
    tls: { ca: readFileSync(`${CERTS}ca.crt`) },
    logger: false,
  });
  client.on('error', () => {});
  await client.connect();
  return client;
}

export interface Seeded {
  uids: Record<string, number>;
  uidValidity: string;
}

/** Appends fixtures to a folder (created if missing) and returns their UIDs. */
export async function seed(user: string, folder: string, fixtures: Fixture[]): Promise<Seeded> {
  const client = await rawImap(user);
  try {
    if (folder !== 'INBOX') {
      const exists = (await client.list()).some((m) => m.path === folder);
      if (!exists) await client.mailboxCreate(folder);
    }
    // Open the folder first: on a brand-new test user Dovecot creates INBOX
    // lazily and changes its UIDVALIDITY once ("UIDVALIDITY changed" warning).
    await client.mailboxOpen(folder, { readOnly: true });
    await client.mailboxClose();
    const uids: Record<string, number> = {};
    let uidValidity = '';
    for (const f of fixtures) {
      const res = await client.append(folder, f.raw, f.flags ?? [], f.date);
      if (!res || res.uid === undefined) throw new Error('seed append failed');
      uids[f.key] = res.uid;
      uidValidity = String(res.uidValidity);
    }
    return { uids, uidValidity };
  } finally {
    await client.logout();
  }
}

export async function createFolder(user: string, folder: string): Promise<void> {
  const client = await rawImap(user);
  try {
    await client.mailboxCreate(folder);
  } finally {
    await client.logout();
  }
}

/** Flags of every message in a folder, keyed by UID. */
export async function flagsOf(user: string, folder: string): Promise<Record<number, string[]>> {
  const client = await rawImap(user);
  try {
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const out: Record<number, string[]> = {};
      for await (const m of client.fetch('1:*', { uid: true, flags: true }, { uid: false })) {
        out[m.uid] = [...(m.flags ?? [])].sort();
      }
      return out;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }
}

export interface RunningServer {
  url: string;
  app: App;
  logs: string[];
  close(): Promise<void>;
}

export async function startServer(
  env: Record<string, string>,
  wrapSession?: (real: ImapSessionFactory) => ImapSessionFactory,
): Promise<RunningServer> {
  const config = loadConfig(env, []);
  const logs: string[] = [];
  const logger = createLogger(config.server.logLevel, (l) => logs.push(l));
  const real = createSessionFactory(config);
  const app = new App(config, logger, wrapSession ? wrapSession(real) : real);
  const http = createHttpApp(app);
  const server: Server = await new Promise((resolve) => {
    const s = http.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    app,
    logs,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await app.shutdown(1000);
    },
  };
}

export async function connectClient(
  url: string,
  token = TOKEN,
  extraHeaders: Record<string, string> = {},
): Promise<Client> {
  const client = new Client({ name: 'imap-mcp-tests', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, ...extraHeaders } },
  });
  await client.connect(transport);
  return client;
}

/** Calls a tool and returns structuredContent, or throws with the error payload. */
export async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (res.isError) {
    const text = res.content[0]?.type === 'text' ? res.content[0].text : '';
    throw Object.assign(new Error(text), { payload: JSON.parse(text || '{}') });
  }
  return res.structuredContent as T;
}

/** Calls a tool expecting an error; returns the error code. */
export async function callError(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (!res.isError) throw new Error(`expected ${name} to fail`);
  const text = res.content[0]?.type === 'text' ? res.content[0].text : '{}';
  try {
    return (JSON.parse(text) as { error: { code: string } }).error.code;
  } catch {
    // Input validation errors from the SDK are plain text.
    return `SDK:${text}`;
  }
}

/** Raw HTTP POST of a JSON-RPC message, for transport-level tests. */
export async function rawPost(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown; headers: Headers }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

export const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'raw', version: '0' },
  },
};

import { readFileSync } from 'node:fs';
import type { AddressInfo, Socket } from 'node:net';
import { createServer as createTcpServer } from 'node:net';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fx from '../fixtures/messages.js';
import {
  baseEnv,
  call,
  callError,
  CERTS,
  connectClient,
  IMAP_STARTTLS_PORT,
  seed,
  startServer,
  uniqueUser,
  type RunningServer,
} from './helpers.js';

type Mode = 'stall' | 'drop' | 'silent';

/** A fake IMAPS server that greets and then misbehaves. */
async function fakeImap(mode: Mode, tls = true) {
  const sockets = new Set<Socket | TLSSocket>();
  let closed = 0;
  let received = '';
  const onConn = (s: Socket | TLSSocket) => {
    sockets.add(s);
    s.on('close', () => {
      sockets.delete(s);
      closed++;
    });
    s.on('error', () => {});
    if (mode !== 'silent') s.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] fake ready\r\n');
    s.on('data', (d: Buffer) => {
      received += d.toString('latin1');
      if (mode === 'drop') s.destroy();
      // 'stall': never answer.
    });
  };
  const server = tls
    ? createTlsServer(
        { key: readFileSync(`${CERTS}server.key`), cert: readFileSync(`${CERTS}server.crt`) },
        onConn,
      )
    : createTcpServer(onConn);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    get open() {
      return sockets.size;
    },
    get closed() {
      return closed;
    },
    get received() {
      return received;
    },
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const user = uniqueUser('stab');
const servers: RunningServer[] = [];
const start = async (env: Record<string, string>) => {
  const s = await startServer(env);
  servers.push(s);
  return s;
};

beforeAll(async () => {
  await seed(user, 'INBOX', [fx.plain]);
});
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

describe('mail server failures', () => {
  it('reports an unreachable server', async () => {
    const s = await start(
      baseEnv(user, { IMAP_HOST: '127.0.0.1', IMAP_PORT: '1', CONNECTION_TIMEOUT_MS: '2000' }),
    );
    const c = await connectClient(s.url);
    expect(await callError(c, 'mail_count_unread', {})).toBe('IMAP_UNAVAILABLE');
    await c.close();
  });

  it('reports rejected credentials without echoing them', async () => {
    const s = await start(baseEnv(user, { IMAP_PASSWORD: 'wrong-password-123' }));
    const c = await connectClient(s.url);
    const res = await c.callTool({ name: 'mail_count_unread', arguments: {} });
    expect(res.isError).toBe(true);
    const text = JSON.stringify(res);
    expect(text).toContain('IMAP_AUTH_FAILED');
    expect(text).not.toContain('wrong-password-123');
    expect(text).not.toContain(user);
    await c.close();
  });

  it('rejects a certificate from an untrusted CA', async () => {
    const s = await start(baseEnv(user, { IMAP_TLS_CA_FILE: `${CERTS}other-ca.crt` }));
    const c = await connectClient(s.url);
    const res = await c.callTool({ name: 'mail_count_unread', arguments: {} });
    expect(JSON.stringify(res)).toContain('TLS verification of the mail server failed');
    await c.close();
  });

  it('rejects the system trust store for a private CA (no implicit trust)', async () => {
    const env = baseEnv(user);
    delete (env as Record<string, string | undefined>).IMAP_TLS_CA_FILE;
    const s = await start(env);
    const c = await connectClient(s.url);
    expect(await callError(c, 'mail_count_unread', {})).toBe('IMAP_UNAVAILABLE');
    await c.close();
  });

  it('works with mandatory STARTTLS', async () => {
    const s = await start(
      baseEnv(user, { IMAP_TLS_MODE: 'starttls', IMAP_PORT: String(IMAP_STARTTLS_PORT) }),
    );
    const c = await connectClient(s.url);
    expect((await call<{ total: number }>(c, 'mail_count_unread', {})).total).toBe(1);
    await c.close();
  });

  it('refuses to continue in cleartext when STARTTLS is required but not offered', async () => {
    const fake = await fakeImap('stall', false);
    try {
      const s = await start(
        baseEnv(user, {
          IMAP_HOST: '127.0.0.1',
          IMAP_PORT: String(fake.port),
          IMAP_TLS_MODE: 'starttls',
          REQUEST_TIMEOUT_MS: '3000',
        }),
      );
      const c = await connectClient(s.url);
      const code = await callError(c, 'mail_count_unread', {});
      expect(['IMAP_UNAVAILABLE', 'IMAP_ERROR', 'TIMEOUT']).toContain(code);
      // The password never crossed the wire in cleartext.
      expect(fake.received).not.toMatch(/LOGIN|AUTHENTICATE/i);
      expect(fake.received).not.toContain('test-password');
      await c.close();
    } finally {
      await fake.close();
    }
  });

  it('times out a stalled server and really closes the connection', async () => {
    const fake = await fakeImap('stall');
    try {
      const s = await start(
        baseEnv(user, {
          IMAP_HOST: 'localhost',
          IMAP_PORT: String(fake.port),
          REQUEST_TIMEOUT_MS: '1500',
        }),
      );
      const c = await connectClient(s.url);
      const t0 = Date.now();
      expect(await callError(c, 'mail_count_unread', {})).toBe('TIMEOUT');
      expect(Date.now() - t0).toBeLessThan(5000);
      await new Promise((r) => setTimeout(r, 300));
      expect(fake.open).toBe(0);
      expect(s.app.limiter.inFlight).toBe(0);
      await c.close();
    } finally {
      await fake.close();
    }
  });

  it('times out a server that never greets', async () => {
    const fake = await fakeImap('silent');
    try {
      const s = await start(
        baseEnv(user, {
          IMAP_HOST: 'localhost',
          IMAP_PORT: String(fake.port),
          CONNECTION_TIMEOUT_MS: '1000',
        }),
      );
      const c = await connectClient(s.url);
      const code = await callError(c, 'mail_count_unread', {});
      expect(['IMAP_UNAVAILABLE', 'TIMEOUT']).toContain(code);
      await new Promise((r) => setTimeout(r, 300));
      expect(fake.open).toBe(0);
      await c.close();
    } finally {
      await fake.close();
    }
  });

  it('handles a connection dropped mid-operation', async () => {
    const fake = await fakeImap('drop');
    try {
      const s = await start(baseEnv(user, { IMAP_HOST: 'localhost', IMAP_PORT: String(fake.port) }));
      const c = await connectClient(s.url);
      expect(await callError(c, 'mail_count_unread', {})).toBe('IMAP_UNAVAILABLE');
      expect(s.app.limiter.inFlight).toBe(0);
      await c.close();
    } finally {
      await fake.close();
    }
  });
});

describe('concurrency and queue limits', () => {
  it('rejects requests beyond MAX_CONCURRENT_REQUESTS + MAX_QUEUED_REQUESTS with BUSY', async () => {
    const fake = await fakeImap('stall');
    try {
      const s = await start(
        baseEnv(user, {
          IMAP_HOST: 'localhost',
          IMAP_PORT: String(fake.port),
          MAX_CONCURRENT_REQUESTS: '1',
          MAX_QUEUED_REQUESTS: '1',
          REQUEST_TIMEOUT_MS: '1500',
        }),
      );
      const clients = await Promise.all([1, 2, 3].map(() => connectClient(s.url)));
      const codes = await Promise.all(clients.map((c) => callError(c, 'mail_count_unread', {})));
      expect(codes.filter((x) => x === 'BUSY')).toHaveLength(1);
      expect(codes.filter((x) => x === 'TIMEOUT')).toHaveLength(2);
      // Never more than one IMAP connection at a time.
      expect(fake.closed).toBeLessThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 300));
      expect(s.app.limiter.inFlight).toBe(0);
      expect(s.app.limiter.queued).toBe(0);
      await Promise.all(clients.map((c) => c.close()));
    } finally {
      await fake.close();
    }
  });

  it('serves many parallel requests against a real server within the limits', async () => {
    const s = await start(baseEnv(user, { MAX_CONCURRENT_REQUESTS: '3', MAX_QUEUED_REQUESTS: '20' }));
    const c = await connectClient(s.url);
    const results = await Promise.all(
      Array.from({ length: 15 }, () => call<{ total: number }>(c, 'mail_count_unread', {})),
    );
    expect(results.every((r) => r.total === 1)).toBe(true);
    expect(s.app.limiter.inFlight).toBe(0);
    await c.close();
  });
});

describe('shutdown', () => {
  it('aborts in-flight IMAP work after the grace period and reports not ready', async () => {
    const fake = await fakeImap('stall');
    try {
      const s = await startServer(
        baseEnv(user, { IMAP_HOST: 'localhost', IMAP_PORT: String(fake.port), REQUEST_TIMEOUT_MS: '30000' }),
      );
      const c = await connectClient(s.url);
      const pending = callError(c, 'mail_count_unread', {});
      await new Promise((r) => setTimeout(r, 300));
      expect(s.app.limiter.inFlight).toBe(1);
      const t0 = Date.now();
      await s.app.shutdown(500);
      expect(await pending).toBe('IMAP_UNAVAILABLE');
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(await s.app.ready()).toBe(false);
      await new Promise((r) => setTimeout(r, 300));
      expect(fake.open).toBe(0);
      await c.close();
      await s.close();
    } finally {
      await fake.close();
    }
  });
});

afterAll(async () => {
  while (servers.length) await servers.pop()!.close();
});

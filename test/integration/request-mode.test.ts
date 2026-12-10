import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fx from '../fixtures/messages.js';
import {
  CERTS,
  call,
  callError,
  connectClient,
  IMAPS_PORT,
  INIT,
  PASSWORD,
  rawPost,
  seed,
  startServer,
  TOKEN,
  uniqueUser,
  type RunningServer,
} from './helpers.js';

// One instance, mailboxes chosen per request through X-IMAP-* headers.
const requestEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  IMAP_CREDENTIALS_SOURCE: 'request',
  IMAP_ALLOWED_HOSTS: 'localhost',
  IMAP_ALLOWED_PORTS: String(IMAPS_PORT),
  IMAP_ALLOW_PRIVATE_ADDRESSES: 'true',
  IMAP_TLS_CA_FILE: `${CERTS}ca.crt`,
  MCP_AUTH_TOKEN: TOKEN,
  MAIL_ACCESS_MODE: 'drafts',
  MAX_DRAFTS_PER_HOUR: '1',
  LOG_LEVEL: 'debug',
  ...extra,
});
const mailboxHeaders = (user: string, password = PASSWORD): Record<string, string> => ({
  'X-IMAP-Host': 'localhost',
  'X-IMAP-Port': String(IMAPS_PORT),
  'X-IMAP-User': user,
  'X-IMAP-Password': password,
  'X-Mail-From-Name': 'Request Mailbox',
});

// A synthetic wrong password, built at runtime so scanners don't mistake it for a key.
const WRONG_PASSWORD = ['wrong', 'password', String(Date.now())].join('-');
const alice = uniqueUser('ra');
const bob = uniqueUser('rb');
let server: RunningServer;

beforeAll(async () => {
  await seed(alice, 'INBOX', [fx.plain]);
  await seed(bob, 'INBOX', [fx.polish, fx.alternative]);
  server = await startServer(requestEnv());
});
afterAll(async () => {
  await server?.close();
});

describe('request credentials mode', () => {
  it('serves different mailboxes from one instance', async () => {
    const a = await connectClient(server.url, TOKEN, mailboxHeaders(alice));
    const b = await connectClient(server.url, TOKEN, mailboxHeaders(bob));
    try {
      expect((await call<{ total: number }>(a, 'mail_count_unread', {})).total).toBe(1);
      expect((await call<{ total: number }>(b, 'mail_count_unread', {})).total).toBe(2);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('uses the login as the draft sender and limits drafts per mailbox', async () => {
    const a = await connectClient(server.url, TOKEN, mailboxHeaders(alice));
    const b = await connectClient(server.url, TOKEN, mailboxHeaders(bob));
    try {
      const d = await call<{ status: string; uid: number }>(a, 'mail_create_draft', {
        to: ['x@example.test'],
        subject: 's',
        body_text: 'b',
      });
      expect(d.status).toBe('created');
      // MAX_DRAFTS_PER_HOUR=1 applies per mailbox: alice is at the limit, bob is not.
      expect(
        await callError(a, 'mail_create_draft', { to: ['x@example.test'], subject: 't', body_text: 'b' }),
      ).toBe('RATE_LIMITED');
      expect(
        (
          await call<{ status: string }>(b, 'mail_create_draft', {
            to: ['x@example.test'],
            subject: 's',
            body_text: 'b',
          })
        ).status,
      ).toBe('created');
      const PostalMime = (await import('postal-mime')).default;
      const { rawImap } = await import('./helpers.js');
      const raw = await rawImap(alice);
      const lock = await raw.getMailboxLock('Drafts', { readOnly: true });
      const msg = await raw.fetchOne(String(d.uid), { source: true }, { uid: true });
      lock.release();
      await raw.logout();
      const parsed = await PostalMime.parse(msg && msg.source ? msg.source : '');
      expect(parsed.from).toMatchObject({ name: 'Request Mailbox', address: alice });
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('rejects requests without mailbox headers before any IMAP work', async () => {
    const r = await rawPost(server.url, INIT, { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.json)).toContain('x-imap-host');
  });

  it('still requires the bearer token', async () => {
    const r = await rawPost(server.url, INIT, mailboxHeaders(alice));
    expect(r.status).toBe(401);
  });

  it('rejects hosts and ports outside the allowlists', async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect(
      (
        await rawPost(server.url, INIT, {
          ...auth,
          ...mailboxHeaders(alice),
          'X-IMAP-Host': 'evil.example.org',
        })
      ).status,
    ).toBe(403);
    expect(
      (await rawPost(server.url, INIT, { ...auth, ...mailboxHeaders(alice), 'X-IMAP-Port': '993' })).status,
    ).toBe(403);
  });

  it('refuses private addresses unless explicitly allowed', async () => {
    const s = await startServer(requestEnv({ IMAP_ALLOW_PRIVATE_ADDRESSES: 'false' }));
    const c = await connectClient(s.url, TOKEN, mailboxHeaders(alice));
    try {
      expect(await callError(c, 'mail_count_unread', {})).toBe('IMAP_HOST_NOT_ALLOWED');
    } finally {
      await c.close();
      await s.close();
    }
  });

  it('rejects a repeated mailbox header instead of merging it', async () => {
    const { request } = await import('node:http');
    const u = new URL(server.url);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: u.hostname, port: u.port, path: '/mcp', method: 'POST' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.setHeader('authorization', `Bearer ${TOKEN}`);
      req.setHeader('content-type', 'application/json');
      req.setHeader('accept', 'application/json, text/event-stream');
      for (const [k, v] of Object.entries(mailboxHeaders(alice))) req.setHeader(k, v);
      req.setHeader('x-imap-user', [alice, bob]);
      req.on('error', reject);
      req.end(JSON.stringify(INIT));
    });
    expect(status).toBe(400);
  });

  it('reports a wrong password without echoing it', async () => {
    const c = await connectClient(server.url, TOKEN, mailboxHeaders(alice, WRONG_PASSWORD));
    try {
      const res = await c.callTool({ name: 'mail_count_unread', arguments: {} });
      expect(JSON.stringify(res)).toContain('IMAP_AUTH_FAILED');
      expect(JSON.stringify(res)).not.toContain(WRONG_PASSWORD);
    } finally {
      await c.close();
    }
  });

  it('reports ready without a mailbox and logs no credentials', async () => {
    const ready = await fetch(server.url.replace('/mcp', '/ready'));
    expect(await ready.json()).toEqual({ status: 'ready' });
    const logs = server.logs.join('\n');
    expect(logs).toContain('"account":"');
    for (const s of [PASSWORD, WRONG_PASSWORD, alice, bob, 'localhost']) {
      expect(logs).not.toContain(s);
    }
  });
});

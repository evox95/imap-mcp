import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fx from '../fixtures/messages.js';
import {
  baseEnv,
  call,
  callError,
  connectClient,
  createFolder,
  flagsOf,
  seed,
  startServer,
  uniqueUser,
  type RunningServer,
  type Seeded,
} from './helpers.js';

interface Summary {
  uid: number;
  uidvalidity: string;
  subject: string | null;
  seen: boolean;
  has_attachments: boolean | null;
  from: { name: string | null; address: string | null }[];
}
interface ListResult {
  folder: string;
  uidvalidity: string;
  messages: Summary[];
  next_cursor: string | null;
  total_matches: number;
}
interface ReadResult {
  uid: number;
  subject: string | null;
  message_id: string | null;
  from: { name: string | null; address: string | null }[];
  reply_to: { address: string | null }[];
  to: { address: string | null }[];
  cc: { address: string | null }[];
  in_reply_to: string | null;
  references: string[];
  body: { untrusted: true; text: string; source: string; truncated: boolean };
  attachments: { filename: string | null; mime_type: string; size: number }[];
  message_truncated: boolean;
  parse_errors: string[];
  seen: boolean;
}

// A local HTTP server: if anything tries to load remote content from a message, it counts the hit.
let hits = 0;
let trap: Server;
let trapUrl = '';

const user = uniqueUser('read');
let server: RunningServer;
let client: Client;
let inbox: Seeded;
let archive: Seeded;
let trapUid = 0;

beforeAll(async () => {
  trap = createServer((_req, res) => {
    hits++;
    res.end('x');
  });
  await new Promise<void>((r) => trap.listen(0, '127.0.0.1', r));
  trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`;

  inbox = await seed(user, 'INBOX', fx.inboxFixtures);
  const trapMsg: fx.Fixture = {
    key: 'trap',
    date: new Date('2026-02-01T00:00:00Z'),
    raw: `From: t@example.test\r\nTo: owner@example.test\r\nSubject: Remote content\r\nMessage-ID: <trap@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<img src="${trapUrl}/pixel.gif"><link rel="stylesheet" href="${trapUrl}/s.css"><iframe src="${trapUrl}/f"></iframe><p>hello remote</p>\r\n`,
  };
  trapUid = (await seed(user, 'INBOX', [trapMsg])).uids.trap!;
  archive = await seed(user, 'Archive/2025', [fx.fromSelf]);
  await seed(user, 'Zażółć gęślą jaźń', [fx.plain]);
  await createFolder(user, 'Private');
  await seed(user, 'Private', [fx.plain]);

  server = await startServer(
    baseEnv(user, {
      IMAP_ALLOWED_FOLDERS: 'INBOX,Archive/2025,Zażółć gęślą jaźń',
      DEFAULT_SEARCH_RESULTS: '5',
    }),
  );
  client = await connectClient(server.url);
});

afterAll(async () => {
  await client?.close();
  await server?.close();
  trap?.close();
});

describe('mail_list_folders', () => {
  it('lists only allowlisted folders with metadata', async () => {
    const res = await call<{
      folders: { path: string; delimiter: string; special_use: string | null; selectable: boolean }[];
    }>(client, 'mail_list_folders');
    const paths = res.folders.map((f) => f.path).sort();
    expect(paths).toEqual(['Archive/2025', 'INBOX', 'Zażółć gęślą jaźń']);
    expect(paths).not.toContain('Private');
    expect(paths).not.toContain('Drafts');
    expect(res.folders.every((f) => f.delimiter === '/' && f.selectable)).toBe(true);
  });
});

describe('mail_list_recent', () => {
  it('returns newest first with metadata and pages with a cursor', async () => {
    const first = await call<ListResult>(client, 'mail_list_recent', { limit: 4 });
    expect(first.folder).toBe('INBOX');
    expect(first.uidvalidity).toBe(inbox.uidValidity);
    expect(first.messages).toHaveLength(4);
    const uids = first.messages.map((m) => m.uid);
    expect(uids).toEqual([...uids].sort((a, b) => b - a));
    expect(first.messages[0]!.uid).toBe(trapUid);
    expect(first.next_cursor).toBeTruthy();

    const all: number[] = [...uids];
    let cursor = first.next_cursor;
    while (cursor) {
      const page = await call<ListResult>(client, 'mail_list_recent', { limit: 4, cursor });
      all.push(...page.messages.map((m) => m.uid));
      cursor = page.next_cursor;
    }
    expect(all).toHaveLength(fx.inboxFixtures.length + 1);
    expect(new Set(all).size).toBe(all.length);
  });

  it('uses the configured default limit', async () => {
    const res = await call<ListResult>(client, 'mail_list_recent', {});
    expect(res.messages).toHaveLength(5);
  });

  it('filters unread messages', async () => {
    const res = await call<ListResult>(client, 'mail_list_recent', { unread_only: true, limit: 50 });
    expect(res.messages.every((m) => !m.seen)).toBe(true);
    expect(res.messages.map((m) => m.uid)).not.toContain(inbox.uids.plain);
    expect(res.messages.length).toBe(fx.inboxFixtures.length + 1 - 2);
  });

  it('reports attachments from the message structure', async () => {
    const res = await call<ListResult>(client, 'mail_list_recent', { limit: 50 });
    const byUid = new Map(res.messages.map((m) => [m.uid, m]));
    expect(byUid.get(inbox.uids.attachment!)!.has_attachments).toBe(true);
    expect(byUid.get(inbox.uids.plain!)!.has_attachments).toBe(false);
  });

  it('rejects a cursor from another query', async () => {
    const first = await call<ListResult>(client, 'mail_list_recent', { limit: 2 });
    expect(
      await callError(client, 'mail_list_recent', { limit: 2, cursor: first.next_cursor, unread_only: true }),
    ).toBe('CURSOR_INVALID');
    expect(await callError(client, 'mail_list_recent', { cursor: 'not-a-cursor!' })).toBe('CURSOR_INVALID');
  });

  it('rejects folders outside the allowlist the same way whether they exist or not', async () => {
    expect(await callError(client, 'mail_list_recent', { folder: 'Private' })).toBe('FOLDER_NOT_ALLOWED');
    expect(await callError(client, 'mail_list_recent', { folder: 'Nope' })).toBe('FOLDER_NOT_ALLOWED');
    expect(await callError(client, 'mail_list_recent', { folder: 'Drafts' })).toBe('FOLDER_NOT_ALLOWED');
    expect(await callError(client, 'mail_list_recent', { folder: '*' })).toBe('INVALID_ARGUMENT');
    expect(await callError(client, 'mail_list_recent', { folder: 'Archive/%' })).toBe('INVALID_ARGUMENT');
    expect(await callError(client, 'mail_list_recent', { folder: 'archive/2025' })).toBe(
      'FOLDER_NOT_ALLOWED',
    );
  });

  it('accepts INBOX case-insensitively and Unicode folder names', async () => {
    const res = await call<ListResult>(client, 'mail_list_recent', { folder: 'inbox', limit: 1 });
    expect(res.folder).toBe('INBOX');
    const pl = await call<ListResult>(client, 'mail_list_recent', { folder: 'Zażółć gęślą jaźń' });
    expect(pl.messages).toHaveLength(1);
  });
});

describe('mail_search', () => {
  const uidsOf = (r: ListResult) => r.messages.map((m) => m.uid).sort((a, b) => a - b);

  it('searches by sender', async () => {
    const r = await call<ListResult>(client, 'mail_search', { from: 'alice@example.test' });
    expect(uidsOf(r)).toEqual([inbox.uids.plain]);
  });

  it('searches by subject, including Polish characters and emoji', async () => {
    expect(uidsOf(await call<ListResult>(client, 'mail_search', { subject: 'quarterly' }))).toEqual([
      inbox.uids.plain,
    ]);
    expect(uidsOf(await call<ListResult>(client, 'mail_search', { subject: 'gęślą' }))).toEqual([
      inbox.uids.polish,
    ]);
    expect(uidsOf(await call<ListResult>(client, 'mail_search', { subject: 'łódź' }))).toEqual([
      inbox.uids.latin2,
    ]);
  });

  it('searches by body text', async () => {
    expect(uidsOf(await call<ListResult>(client, 'mail_search', { body: 'zebra-alpha' }))).toEqual([
      inbox.uids.plain,
    ]);
    expect(uidsOf(await call<ListResult>(client, 'mail_search', { body: 'łódki' }))).toEqual([
      inbox.uids.polish,
    ]);
  });

  it('searches recipients in To and Cc', async () => {
    expect(uidsOf(await call<ListResult>(client, 'mail_search', { to: 'dave@example.test' }))).toEqual([
      inbox.uids.alternative,
    ]);
    expect(uidsOf(await call<ListResult>(client, 'mail_search', { to: 'carol@example.test' }))).toEqual([
      inbox.uids.alternative,
    ]);
  });

  it('searches by received date range', async () => {
    const r = await call<ListResult>(client, 'mail_search', {
      since: '2026-01-15',
      before: '2026-01-21',
      limit: 50,
    });
    expect(uidsOf(r)).toEqual([inbox.uids.alternative, inbox.uids.attachment].sort((a, b) => a! - b!));
    expect(await callError(client, 'mail_search', { since: '2026-13-01' })).toBe('INVALID_ARGUMENT');
    expect(await callError(client, 'mail_search', { since: '2026-02-01', before: '2026-01-01' })).toBe(
      'INVALID_ARGUMENT',
    );
  });

  it('combines filters', async () => {
    const r = await call<ListResult>(client, 'mail_search', {
      from: 'example.test',
      unread_only: true,
      body: 'zebra',
    });
    expect(uidsOf(r)).toEqual([inbox.uids.alternative]);
  });

  it('filters by attachment presence and pages correctly', async () => {
    const r = await call<ListResult>(client, 'mail_search', { has_attachments: true, limit: 50 });
    expect(uidsOf(r)).toEqual([inbox.uids.attachment]);
    const none = await call<ListResult>(client, 'mail_search', { has_attachments: false, limit: 3 });
    expect(none.messages.every((m) => m.has_attachments === false)).toBe(true);
    expect(none.next_cursor).toBeTruthy();
  });

  it('rejects control characters in search terms', async () => {
    expect(await callError(client, 'mail_search', { subject: 'a\r\nb' })).toBe('INVALID_ARGUMENT');
  });
});

describe('mail_read', () => {
  const read = (uid: number, uidvalidity = inbox.uidValidity, folder = 'INBOX') =>
    call<ReadResult>(client, 'mail_read', { folder, uid, uidvalidity });

  it('reads a plain-text message and marks the body untrusted', async () => {
    const r = await read(inbox.uids.plain!);
    expect(r.subject).toBe('Quarterly report');
    expect(r.message_id).toBe('<plain-1@example.test>');
    expect(r.from[0]).toEqual({ name: 'Alice Example', address: 'alice@example.test' });
    expect(r.body.untrusted).toBe(true);
    expect(r.body.source).toBe('plain');
    expect(r.body.text).toContain('Keyword: zebra-alpha.');
  });

  it('decodes Polish characters, emoji and encoded words', async () => {
    const r = await read(inbox.uids.polish!);
    expect(r.subject).toBe('Zażółć gęślą jaźń 🚀');
    expect(r.from[0]!.name).toBe('Zbigniew Łącki');
    expect(r.body.text).toContain('proszę o potwierdzenie zamówienia żółtej łódki. 🚀😀');
  });

  it('decodes ISO-8859-2 bodies and headers', async () => {
    const r = await read(inbox.uids.latin2!);
    expect(r.subject).toBe('Piękna łódź');
    expect(r.body.text.trim()).toBe('Zażółć gęślą jaźń');
  });

  it('converts HTML-only mail to text without scripts and without loading remote content', async () => {
    const r = await read(inbox.uids.html!);
    expect(r.body.source).toBe('html');
    expect(r.body.text).toContain('News & updates');
    expect(r.body.text).not.toContain('alert(');
    expect(r.body.text).not.toContain('<');
    const t = await read(trapUid);
    expect(t.body.text).toContain('hello remote');
    await new Promise((res) => setTimeout(res, 200));
    expect(hits).toBe(0);
  });

  it('prefers the text part of multipart/alternative and returns threading headers', async () => {
    const r = await read(inbox.uids.alternative!);
    expect(r.body.source).toBe('plain');
    expect(r.body.text.trim()).toBe('Can we meet on Tuesday? Keyword: zebra-beta.');
    expect(r.reply_to[0]!.address).toBe('bob.replies@example.test');
    expect(r.to.map((a) => a.address)).toEqual(['owner@example.test', 'carol@example.test']);
    expect(r.cc.map((a) => a.address)).toEqual(['dave@example.test']);
    expect(r.in_reply_to).toBe('<thread-0@example.test>');
    expect(r.references).toEqual(['<thread-root@example.test>', '<thread-0@example.test>']);
  });

  it('returns attachment metadata without content', async () => {
    const r = await read(inbox.uids.attachment!);
    expect(r.attachments).toHaveLength(1);
    expect(r.attachments[0]).toMatchObject({ filename: 'invoice.pdf', mime_type: 'application/pdf' });
    expect(r.attachments[0]!.size).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain('JVBERi0');
  });

  it('handles unusual headers and groups', async () => {
    const r = await read(inbox.uids.odd!);
    expect(r.subject).toBe(
      'This is a very long subject line that is folded across two header lines on purpose',
    );
    expect(r.from[0]!.name).toBe('Quoted, Name');
    expect(r.body.text).toContain('Plain body without charset.');
  });

  it('does not fail on broken MIME', async () => {
    const r = await read(inbox.uids.broken!);
    expect(r.subject).toBe('Broken MIME');
    expect(Array.isArray(r.parse_errors)).toBe(true);
  });

  it('truncates messages above MAX_MESSAGE_BYTES and bodies above MAX_MESSAGE_BODY_LENGTH', async () => {
    const r = await read(inbox.uids.large!);
    expect(r.message_truncated).toBe(true);
    expect(r.body.truncated).toBe(true);
    expect(r.body.text.length).toBeLessThanOrEqual(50_000);
    expect(r.subject).toBe('Large message');
  });

  it('never changes \\Seen or any other flag', async () => {
    const before = await flagsOf(user, 'INBOX');
    for (const uid of Object.values(inbox.uids)) await read(uid);
    await call(client, 'mail_list_recent', { limit: 50 });
    await call(client, 'mail_search', { body: 'zebra' });
    await call(client, 'mail_count_unread', {});
    expect(await flagsOf(user, 'INBOX')).toEqual(before);
  });

  it('refuses a mismatched UIDVALIDITY instead of reading another message', async () => {
    expect(
      await callError(client, 'mail_read', {
        folder: 'INBOX',
        uid: inbox.uids.plain,
        uidvalidity: String(Number(inbox.uidValidity) + 1),
      }),
    ).toBe('UIDVALIDITY_MISMATCH');
  });

  it('reports missing messages', async () => {
    expect(
      await callError(client, 'mail_read', { folder: 'INBOX', uid: 999999, uidvalidity: inbox.uidValidity }),
    ).toBe('MESSAGE_NOT_FOUND');
  });

  it('accepts uidvalidity given as a number', async () => {
    const r = await call<ReadResult>(client, 'mail_read', {
      folder: 'INBOX',
      uid: inbox.uids.plain,
      uidvalidity: Number(inbox.uidValidity),
    });
    expect(r.uid).toBe(inbox.uids.plain);
  });

  it('enforces the allowlist on read', async () => {
    expect(await callError(client, 'mail_read', { folder: 'Private', uid: 1, uidvalidity: '1' })).toBe(
      'FOLDER_NOT_ALLOWED',
    );
  });

  it('reads from a nested folder', async () => {
    const r = await read(archive.uids.self!, archive.uidValidity, 'Archive/2025');
    expect(r.subject).toBe('Re: Offer');
  });

  it('rejects invalid identifiers through schema validation', async () => {
    const code = await callError(client, 'mail_read', { folder: 'INBOX', uid: -1, uidvalidity: 'abc' });
    expect(code.startsWith('SDK:')).toBe(true);
  });
});

describe('mail_count_unread', () => {
  it('counts unread messages with STATUS', async () => {
    const r = await call<{ unread: number; total: number; folder: string }>(client, 'mail_count_unread', {});
    expect(r.folder).toBe('INBOX');
    expect(r.total).toBe(fx.inboxFixtures.length + 1);
    expect(r.unread).toBe(fx.inboxFixtures.length + 1 - 2);
  });
});

describe('logs', () => {
  it('contain no credentials, addresses, subjects or body text', () => {
    const all = server.logs.join('\n');
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [
      'test-password',
      'test-token-',
      'alice@example.test',
      'Quarterly',
      'zebra',
      'Zażółć',
      user,
    ]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('response size limit', () => {
  it('keeps list results within MAX_RESPONSE_BYTES and pages the rest', async () => {
    const u = uniqueUser('size');
    const big = (i: number): fx.Fixture => ({
      key: `big${i}`,
      date: new Date(Date.UTC(2026, 1, 1, 0, i)),
      raw: `From: a@example.test\r\nTo: ${Array.from({ length: 80 }, (_, j) => `"Recipient \\\\ ${j} ${'\\\\'.repeat(40)}" <r${j}@example.test>`).join(', ')}\r\nSubject: ${'\\'.repeat(900)}\r\nMessage-ID: <big${i}@example.test>\r\n\r\nbody\r\n`,
    });
    await seed(
      u,
      'INBOX',
      Array.from({ length: 12 }, (_, i) => big(i)),
    );
    const s = await startServer(
      baseEnv(u, { MAX_RESPONSE_BYTES: String(64 * 1024), MAX_SEARCH_RESULTS: '100' }),
    );
    const c = await connectClient(s.url);
    try {
      const res = await c.callTool({ name: 'mail_list_recent', arguments: { limit: 12 } });
      expect(res.isError).toBeFalsy();
      const bytes = Buffer.byteLength(JSON.stringify(res));
      expect(bytes).toBeLessThanOrEqual(64 * 1024);
      const page = res.structuredContent as { messages: unknown[]; next_cursor: string | null };
      expect(page.messages.length).toBeGreaterThan(0);
      expect(page.messages.length).toBeLessThan(12);
      expect(page.next_cursor).toBeTruthy();
    } finally {
      await c.close();
      await s.close();
    }
  });
});

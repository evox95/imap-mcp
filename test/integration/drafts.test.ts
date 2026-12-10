import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import PostalMime from 'postal-mime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fx from '../fixtures/messages.js';
import {
  baseEnv,
  call,
  callError,
  connectClient,
  createFolder,
  flagsOf,
  rawImap,
  seed,
  startServer,
  uniqueUser,
  type RunningServer,
  type Seeded,
} from './helpers.js';

interface DraftResult {
  status: 'created' | 'already_exists';
  saved_as_draft: true;
  drafts_folder: string;
  uid: number | null;
  uidvalidity: string | null;
  message_id: string;
  to: { address: string }[];
  cc: { address: string }[];
  subject: string;
  warnings: string[];
}

const draftsEnv = (user: string, extra: Record<string, string> = {}) =>
  baseEnv(user, {
    MAIL_ACCESS_MODE: 'drafts',
    MAIL_FROM_ADDRESS: 'owner@example.test',
    MAIL_FROM_NAME: 'Mailbox Owner',
    MAIL_SENDER_ALIASES: 'owner-alias@example.test',
    IMAP_ALLOWED_FOLDERS: 'INBOX,Sent',
    ...extra,
  });

/** Fetches a stored message and its flags straight from IMAP. */
async function fetchRaw(user: string, folder: string, uid: number) {
  const c = await rawImap(user);
  try {
    const lock = await c.getMailboxLock(folder, { readOnly: true });
    try {
      const m = await c.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true });
      if (!m || !m.source) throw new Error('not found');
      return {
        raw: m.source.toString('utf8'),
        flags: [...(m.flags ?? [])],
        parsed: await PostalMime.parse(m.source),
      };
    } finally {
      lock.release();
    }
  } finally {
    await c.logout();
  }
}

async function count(user: string, folder: string): Promise<number> {
  const c = await rawImap(user);
  try {
    const s = await c.status(folder, { messages: true });
    return s ? (s.messages ?? 0) : 0;
  } finally {
    await c.logout();
  }
}

describe('drafts mode', () => {
  const user = uniqueUser('drafts');
  let server: RunningServer;
  let client: Client;
  let inbox: Seeded;
  let sent: Seeded;

  beforeAll(async () => {
    inbox = await seed(user, 'INBOX', [fx.plain, fx.alternative, fx.polish]);
    sent = await seed(user, 'Sent', [fx.fromSelf]);
    server = await startServer(draftsEnv(user, { MAX_DRAFTS_PER_HOUR: '12' }));
    client = await connectClient(server.url);
  });
  afterAll(async () => {
    await client?.close();
    await server?.close();
  });

  it('lists the draft tools with write annotations', async () => {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual(
      [
        'mail_count_unread',
        'mail_create_draft',
        'mail_list_folders',
        'mail_list_recent',
        'mail_read',
        'mail_reply_draft',
        'mail_search',
      ].sort(),
    );
    expect(byName.get('mail_create_draft')!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(byName.get('mail_read')!.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get('mail_read')!.outputSchema).toBeDefined();
  });

  it('creates a new draft with \\Draft flag, fixed sender and valid MIME', async () => {
    const r = await call<DraftResult>(client, 'mail_create_draft', {
      to: ['Zoë Ünicode <zoe@example.test>', 'bob@example.test'],
      cc: ['carol@example.test'],
      bcc: ['hidden@example.test'],
      subject: 'Wycena – zażółć 🚀',
      body_text: 'Dzień dobry,\nw załączeniu wycena.\n\nPozdrawiam',
    });
    expect(r).toMatchObject({ status: 'created', saved_as_draft: true, drafts_folder: 'Drafts' });
    expect(r.uid).toBeGreaterThan(0);
    expect(r.uidvalidity).toMatch(/^\d+$/);
    const stored = await fetchRaw(user, 'Drafts', r.uid!);
    expect(stored.flags).toContain('\\Draft');
    expect(stored.parsed.from).toMatchObject({ name: 'Mailbox Owner', address: 'owner@example.test' });
    expect(stored.parsed.to?.map((a) => ('address' in a ? a.address : ''))).toEqual([
      'zoe@example.test',
      'bob@example.test',
    ]);
    expect(stored.parsed.cc?.map((a) => ('address' in a ? a.address : ''))).toEqual(['carol@example.test']);
    expect(stored.parsed.bcc?.map((a) => ('address' in a ? a.address : ''))).toEqual(['hidden@example.test']);
    expect(stored.parsed.subject).toBe('Wycena – zażółć 🚀');
    expect(stored.parsed.text?.trim()).toBe('Dzień dobry,\nw załączeniu wycena.\n\nPozdrawiam');
    expect(stored.parsed.messageId).toBe(r.message_id);
    expect(stored.raw).toMatch(/\r\nMIME-Version: 1\.0\r\n/);
    expect(stored.raw).not.toMatch(/^X-/m);
  });

  it('creates a reply with Reply-To recipient, Re: subject and threading headers', async () => {
    const before = await flagsOf(user, 'INBOX');
    const r = await call<DraftResult>(client, 'mail_reply_draft', {
      source_folder: 'INBOX',
      source_uid: inbox.uids.alternative,
      source_uidvalidity: inbox.uidValidity,
      body_text: 'Tuesday works.',
    });
    expect(r.subject).toBe('Re: Meeting next week');
    expect(r.to.map((a) => a.address)).toEqual(['bob.replies@example.test']);
    expect(r.cc).toEqual([]);
    const stored = await fetchRaw(user, 'Drafts', r.uid!);
    expect(stored.parsed.inReplyTo).toBe('<alt-1@example.test>');
    expect(stored.parsed.references?.split(/\s+/)).toEqual([
      '<thread-root@example.test>',
      '<thread-0@example.test>',
      '<alt-1@example.test>',
    ]);
    expect(stored.parsed.from).toMatchObject({ address: 'owner@example.test' });
    expect(stored.parsed.text?.trim()).toBe('Tuesday works.');
    // The source message was neither modified nor marked as read.
    expect(await flagsOf(user, 'INBOX')).toEqual(before);
  });

  it('reply_all adds original To and Cc, without self, duplicates or Bcc', async () => {
    const r = await call<DraftResult>(client, 'mail_reply_draft', {
      source_folder: 'INBOX',
      source_uid: inbox.uids.alternative,
      source_uidvalidity: inbox.uidValidity,
      body_text: 'All: Tuesday works.',
      reply_all: true,
    });
    expect(r.to.map((a) => a.address)).toEqual(['bob.replies@example.test']);
    expect(r.cc.map((a) => a.address).sort()).toEqual(['carol@example.test', 'dave@example.test']);
    const stored = await fetchRaw(user, 'Drafts', r.uid!);
    const recipients = [...(stored.parsed.to ?? []), ...(stored.parsed.cc ?? [])].map((a) =>
      'address' in a ? a.address : '',
    );
    expect(recipients.sort()).toEqual([
      'bob.replies@example.test',
      'carol@example.test',
      'dave@example.test',
    ]);
    expect(stored.parsed.bcc).toBeUndefined();
  });

  it('replying to own sent message addresses the original recipients and drops aliases', async () => {
    const r = await call<DraftResult>(client, 'mail_reply_draft', {
      source_folder: 'Sent',
      source_uid: sent.uids.self,
      source_uidvalidity: sent.uidValidity,
      body_text: 'Follow-up.',
      reply_all: true,
    });
    expect(r.to.map((a) => a.address)).toEqual(['frank@example.test']);
    expect(r.cc).toEqual([]);
    expect(r.subject).toBe('Re: Offer');
  });

  it('include_quote appends the quoted source text', async () => {
    const r = await call<DraftResult>(client, 'mail_reply_draft', {
      source_folder: 'INBOX',
      source_uid: inbox.uids.polish,
      source_uidvalidity: inbox.uidValidity,
      body_text: 'Potwierdzam.',
      include_quote: true,
    });
    const stored = await fetchRaw(user, 'Drafts', r.uid!);
    expect(stored.parsed.text).toContain('Potwierdzam.');
    expect(stored.parsed.text).toMatch(/^> Dzień dobry, proszę o potwierdzenie/m);
    expect(stored.parsed.text).toMatch(
      /^On 2026-01-10T08:30:00\.000Z, Zbigniew Łącki <zbyszek@example\.test> wrote:$/m,
    );
    // No empty quote line left over from the source's trailing newline.
    expect(stored.parsed.text?.trimEnd()).not.toMatch(/\n>$/);
    expect(stored.parsed.subject).toBe('Re: Zażółć gęślą jaźń 🚀');
  });

  it('is idempotent with idempotency_key and detects conflicting reuse', async () => {
    const args = {
      to: ['retry@example.test'],
      subject: 'Retry me',
      body_text: 'Same content',
      idempotency_key: 'n8n-exec-42-item-1',
    };
    const n0 = await count(user, 'Drafts');
    const a = await call<DraftResult>(client, 'mail_create_draft', args);
    const b = await call<DraftResult>(client, 'mail_create_draft', args);
    expect(a.status).toBe('created');
    expect(b.status).toBe('already_exists');
    expect(b.uid).toBe(a.uid);
    expect(b.message_id).toBe(a.message_id);
    expect(await count(user, 'Drafts')).toBe(n0 + 1);
    expect(await callError(client, 'mail_create_draft', { ...args, body_text: 'Different' })).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
  });

  it('keeps idempotency across a server restart (state lives in the mailbox)', async () => {
    const args = {
      to: ['restart@example.test'],
      subject: 'Restart',
      body_text: 'x',
      idempotency_key: 'restart-key',
    };
    const a = await call<DraftResult>(client, 'mail_create_draft', args);
    const s2 = await startServer(draftsEnv(user));
    const c2 = await connectClient(s2.url);
    try {
      const b = await call<DraftResult>(c2, 'mail_create_draft', args);
      expect(b.status).toBe('already_exists');
      expect(b.uid).toBe(a.uid);
    } finally {
      await c2.close();
      await s2.close();
    }
  });

  it('finds a keyed reply draft on retry even after the source message is gone', async () => {
    const extra = await seed(user, 'INBOX', [{ ...fx.plain, key: 'gone' }]);
    const args = {
      source_folder: 'INBOX',
      source_uid: extra.uids.gone,
      source_uidvalidity: extra.uidValidity,
      body_text: 'Reply to a message that will be deleted.',
      idempotency_key: 'reply-retry-after-delete',
    };
    const a = await call<DraftResult>(client, 'mail_reply_draft', args);
    expect(a.status).toBe('created');
    const raw = await rawImap(user);
    await raw.mailboxOpen('INBOX');
    await raw.messageDelete(String(extra.uids.gone), { uid: true });
    await raw.logout();
    const b = await call<DraftResult>(client, 'mail_reply_draft', args);
    expect(b.status).toBe('already_exists');
    expect(b.uid).toBe(a.uid);
  });

  it('treats "inbox" and "INBOX" as the same source for idempotency', async () => {
    const base = {
      source_uid: inbox.uids.plain,
      source_uidvalidity: inbox.uidValidity,
      body_text: 'alias check',
      idempotency_key: 'inbox-alias',
    };
    const a = await call<DraftResult>(client, 'mail_reply_draft', { ...base, source_folder: 'INBOX' });
    const b = await call<DraftResult>(client, 'mail_reply_draft', { ...base, source_folder: 'inbox' });
    expect(a.status).toBe('created');
    expect(b.status).toBe('already_exists');
  });

  it('never overwrites existing drafts', async () => {
    const before = await count(user, 'Drafts');
    await call(client, 'mail_create_draft', { to: ['x@example.test'], subject: 'a', body_text: 'a' });
    await call(client, 'mail_create_draft', { to: ['x@example.test'], subject: 'a', body_text: 'a' });
    expect(await count(user, 'Drafts')).toBe(before + 2);
  });

  it('rejects header injection and invalid addresses', async () => {
    const base = { to: ['ok@example.test'], subject: 'ok', body_text: 'ok' };
    expect(
      await callError(client, 'mail_create_draft', { ...base, subject: 'Hi\r\nBcc: evil@example.org' }),
    ).toBe('INVALID_ARGUMENT');
    expect(await callError(client, 'mail_create_draft', { ...base, subject: 'Hi\nX-Evil: 1' })).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      await callError(client, 'mail_create_draft', {
        ...base,
        to: ['ok@example.test\r\nBcc: evil@example.org'],
      }),
    ).toBe('INVALID_ARGUMENT');
    expect(
      await callError(client, 'mail_create_draft', { ...base, to: ['a@example.test, b@example.test'] }),
    ).toBe('INVALID_ARGUMENT');
    expect(await callError(client, 'mail_create_draft', { ...base, to: ['not-an-address'] })).toBe(
      'INVALID_ARGUMENT',
    );
    expect(await callError(client, 'mail_create_draft', { ...base, to: ['"Evil" <a@b@example.test>'] })).toBe(
      'INVALID_ARGUMENT',
    );
    expect(await callError(client, 'mail_create_draft', { ...base, to: ['Team: a@example.test;'] })).toBe(
      'INVALID_ARGUMENT',
    );
  });

  it('ignores attempts to pass extra fields such as from or headers', async () => {
    const r = await call<DraftResult>(client, 'mail_create_draft', {
      to: ['ok@example.test'],
      subject: 'fields',
      body_text: 'x',
      from: 'ceo@example.org',
      headers: { 'X-Evil': '1' },
      attachments: [{ path: '/etc/passwd' }],
    });
    const stored = await fetchRaw(user, 'Drafts', r.uid!);
    expect(stored.parsed.from).toMatchObject({ address: 'owner@example.test' });
    expect(stored.raw).not.toContain('X-Evil');
    expect(stored.raw).not.toContain('root:');
    expect(stored.parsed.attachments).toHaveLength(0);
  });

  it('limits recipients and body size', async () => {
    const many = Array.from({ length: 11 }, (_, i) => `r${i}@example.test`);
    expect(await callError(client, 'mail_create_draft', { to: many, subject: 's', body_text: 'b' })).toMatch(
      /^(SDK:|INVALID_ARGUMENT)/,
    );
    expect(
      await callError(client, 'mail_create_draft', {
        to: many.slice(0, 5),
        cc: many.slice(5, 10),
        bcc: ['z@example.test'],
        subject: 's',
        body_text: 'b',
      }),
    ).toBe('INVALID_ARGUMENT');
    expect(
      await callError(client, 'mail_create_draft', {
        to: ['a@example.test'],
        subject: 's',
        body_text: 'x'.repeat(50_001),
      }),
    ).toMatch(/^SDK:/);
  });

  it('refuses a source message with a stale UIDVALIDITY', async () => {
    expect(
      await callError(client, 'mail_reply_draft', {
        source_folder: 'INBOX',
        source_uid: inbox.uids.plain,
        source_uidvalidity: '1',
        body_text: 'x',
      }),
    ).toBe('UIDVALIDITY_MISMATCH');
  });

  it('cannot reply to messages in folders outside the allowlist', async () => {
    await createFolder(user, 'Private');
    expect(
      await callError(client, 'mail_reply_draft', {
        source_folder: 'Private',
        source_uid: 1,
        source_uidvalidity: '1',
        body_text: 'x',
      }),
    ).toBe('FOLDER_NOT_ALLOWED');
  });

  it('enforces MAX_DRAFTS_PER_HOUR', async () => {
    let code = '';
    for (let i = 0; i < 15 && code === ''; i++) {
      try {
        await call(client, 'mail_create_draft', {
          to: ['rate@example.test'],
          subject: `r${i}`,
          body_text: 'x',
        });
      } catch (e) {
        code = (e as { payload: { error: { code: string } } }).payload.error.code;
      }
    }
    expect(code).toBe('RATE_LIMITED');
  });

  it('logs draft counts but no recipients, subjects or bodies', () => {
    const all = server.logs.join('\n');
    expect(all).toContain('"drafts_created":1');
    for (const s of ['zoe@example.test', 'Wycena', 'Tuesday works', 'owner@example.test', 'n8n-exec-42']) {
      expect(all).not.toContain(s);
    }
  });
});

describe('draft result after a stalled cleanup', () => {
  it('reports a saved draft even when closing the connection hits the deadline', async () => {
    const user = uniqueUser('stall');
    await seed(user, 'INBOX', [fx.plain]);
    // After the draft work finishes, the session never completes its cleanup until aborted,
    // like a LOGOUT that hangs. The request deadline fires after APPEND succeeded.
    const s = await startServer(
      draftsEnv(user, { REQUEST_TIMEOUT_MS: '1500' }),
      (real) => (signal, mailbox, fn) =>
        real(signal, mailbox, async (c) => {
          const r = await fn(c);
          await new Promise((res) => signal.addEventListener('abort', res, { once: true }));
          return r;
        }),
    );
    const c = await connectClient(s.url);
    try {
      const r = await call<DraftResult>(c, 'mail_create_draft', {
        to: ['a@example.test'],
        subject: 'stalled',
        body_text: 'x',
      });
      expect(r.status).toBe('created');
      expect(await count(user, 'Drafts')).toBe(1);
    } finally {
      await c.close();
      await s.close();
    }
  });
});

describe('drafts folder resolution', () => {
  it('uses IMAP_DRAFTS_FOLDER when configured', async () => {
    const user = uniqueUser('df');
    await createFolder(user, 'Work Drafts');
    const s = await startServer(draftsEnv(user, { IMAP_DRAFTS_FOLDER: 'Work Drafts' }));
    const c = await connectClient(s.url);
    try {
      const r = await call<DraftResult>(c, 'mail_create_draft', {
        to: ['a@example.test'],
        subject: 's',
        body_text: 'b',
      });
      expect(r.drafts_folder).toBe('Work Drafts');
      expect(await count(user, 'Work Drafts')).toBe(1);
      expect(await count(user, 'Drafts')).toBe(0);
    } finally {
      await c.close();
      await s.close();
    }
  });

  it('fails clearly and writes nothing when the configured folder does not exist', async () => {
    const user = uniqueUser('df');
    await seed(user, 'INBOX', [fx.plain]);
    const s = await startServer(draftsEnv(user, { IMAP_DRAFTS_FOLDER: 'Missing' }));
    const c = await connectClient(s.url);
    try {
      expect(
        await callError(c, 'mail_create_draft', { to: ['a@example.test'], subject: 's', body_text: 'b' }),
      ).toBe('DRAFTS_FOLDER_UNAVAILABLE');
      expect(await count(user, 'INBOX')).toBe(1);
      const cl = await rawImap(user);
      const folders = (await cl.list()).map((f) => f.path);
      await cl.logout();
      expect(folders).not.toContain('Missing');
    } finally {
      await c.close();
      await s.close();
    }
  });
});

describe('readonly mode', () => {
  const user = uniqueUser('ro');
  let server: RunningServer;
  let client: Client;
  let inbox: Seeded;

  beforeAll(async () => {
    inbox = await seed(user, 'INBOX', [fx.plain]);
    server = await startServer(baseEnv(user, { MAIL_FROM_ADDRESS: 'owner@example.test' }));
    client = await connectClient(server.url);
  });
  afterAll(async () => {
    await client?.close();
    await server?.close();
  });

  it('does not register draft tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain('mail_create_draft');
    expect(tools.map((t) => t.name)).not.toContain('mail_reply_draft');
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it('rejects draft tool calls', async () => {
    const res = await client.callTool({
      name: 'mail_create_draft',
      arguments: { to: ['a@example.test'], subject: 's', body_text: 'b' },
    });
    expect(res.isError).toBe(true);
    expect(await count(user, 'Drafts')).toBe(0);
  });

  it('refuses writes in the service layer even when called directly', async () => {
    await expect(
      server.app.withImap(server.app.configuredMailbox!, (c) =>
        server.app.drafts.createDraft(c, server.app.configuredMailbox!, {
          to: ['a@example.test'],
          subject: 's',
          body_text: 'b',
        }),
      ),
    ).rejects.toMatchObject({ code: 'DRAFTS_DISABLED' });
    await expect(
      server.app.withImap(server.app.configuredMailbox!, (c) =>
        server.app.drafts.replyDraft(c, server.app.configuredMailbox!, {
          source_folder: 'INBOX',
          source_uid: inbox.uids.plain!,
          source_uidvalidity: inbox.uidValidity,
          body_text: 'b',
        }),
      ),
    ).rejects.toMatchObject({ code: 'DRAFTS_DISABLED' });
    expect(await count(user, 'Drafts')).toBe(0);
  });

  it('MCP_ALLOWED_TOOLS narrows the tool list further', async () => {
    const s = await startServer(baseEnv(user, { MCP_ALLOWED_TOOLS: 'mail_list_recent,mail_read' }));
    const c = await connectClient(s.url);
    try {
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['mail_list_recent', 'mail_read']);
      expect((await c.callTool({ name: 'mail_search', arguments: {} })).isError).toBe(true);
    } finally {
      await c.close();
      await s.close();
    }
  });
});

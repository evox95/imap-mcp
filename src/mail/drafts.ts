import { createHash, randomBytes } from 'node:crypto';
import type { ImapFlow } from 'imapflow';
import type { Config } from '../config.js';
import { ToolError } from '../errors.js';
import { isInbox, resolveDraftsFolder } from '../imap/folders.js';
import type { DraftRateLimits } from '../ratelimit.js';
import type { Mailbox } from '../imap/mailbox.js';
import { dedupe, normalizeAddress, parseRecipient, replyRecipients, type Recipient } from './address.js';
import { MAX_ADDRESSES } from './summary.js';
import { buildDraft, messageIdDomain, quoteBody, replyReferences, replySubject } from './compose.js';
import type { MailReader } from './reader.js';

export interface DraftResult {
  status: 'created' | 'already_exists';
  saved_as_draft: true;
  drafts_folder: string;
  uid: number | null;
  uidvalidity: string | null;
  message_id: string;
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
  subject: string;
  warnings: string[];
}

export interface CreateDraftArgs {
  to: string[];
  cc?: string[] | undefined;
  bcc?: string[] | undefined;
  subject: string;
  body_text: string;
  idempotency_key?: string | undefined;
}

export interface ReplyDraftArgs {
  source_folder: string;
  source_uid: number;
  source_uidvalidity: string;
  body_text: string;
  reply_all?: boolean | undefined;
  include_quote?: boolean | undefined;
  idempotency_key?: string | undefined;
}

/** Lets the caller tell an interrupted APPEND (ambiguous) from an earlier failure. */
export interface DraftProgress {
  state: 'preparing' | 'appending' | 'settled';
  /** Set once APPEND has succeeded, so the caller can report it even if cleanup times out. */
  result?: DraftResult;
}

interface KeyContext {
  folder: string;
  messageId: string;
  hasKey: boolean;
}

const MAX_SUBJECT_LENGTH = 500;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const BODY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Creates drafts by APPENDing a plain-text message with the \Draft flag to the
 * drafts folder. Nothing is ever sent, and no existing message is modified.
 */
export class DraftService {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly config: Config,
    private readonly reader: MailReader,
    private readonly rateLimits: DraftRateLimits,
  ) {}

  async createDraft(
    client: ImapFlow,
    mailbox: Mailbox,
    args: CreateDraftArgs,
    progress: DraftProgress = { state: 'preparing' },
  ): Promise<DraftResult> {
    const from = this.requireEnabled(mailbox);
    const to = dedupe(args.to.map(parseRecipient));
    const cc = dedupe(
      (args.cc ?? []).map(parseRecipient),
      new Set(to.map((r) => normalizeAddress(r.address))),
    );
    const bcc = dedupe(
      (args.bcc ?? []).map(parseRecipient),
      new Set([...to, ...cc].map((r) => normalizeAddress(r.address))),
    );
    if (to.length === 0) throw new ToolError('INVALID_ARGUMENT', 'At least one "to" recipient is required.');
    this.checkRecipientCount(to.length + cc.length + bcc.length);
    const subject = this.subject(args.subject);
    const text = this.body(args.body_text);
    return this.withKey(
      client,
      mailbox,
      from,
      args.idempotency_key,
      ['new', to, cc, bcc, subject, text],
      (ctx) => this.save(client, mailbox, from, ctx, { to, cc, bcc, subject, text, warnings: [] }, progress),
    );
  }

  async replyDraft(
    client: ImapFlow,
    mailbox: Mailbox,
    args: ReplyDraftArgs,
    progress: DraftProgress = { state: 'preparing' },
  ): Promise<DraftResult> {
    const from = this.requireEnabled(mailbox);
    const body = this.body(args.body_text);
    // The key is checked before the source is loaded, so a retry still finds its
    // draft after the source message was moved or deleted.
    const request = [
      'reply',
      // Same logical folder, same hash: "inbox" and "INBOX" are one mailbox.
      isInbox(args.source_folder) ? 'INBOX' : args.source_folder,
      args.source_uidvalidity,
      args.source_uid,
      body,
      args.reply_all === true,
      args.include_quote === true,
    ];
    return this.withKey(client, mailbox, from, args.idempotency_key, request, async (ctx) => {
      const source = await this.reader.loadReplySource(
        client,
        { folder: args.source_folder, uid: args.source_uid, uidvalidity: args.source_uidvalidity },
        args.include_quote === true,
      );
      if (args.reply_all && (source.to.length >= MAX_ADDRESSES || source.cc.length >= MAX_ADDRESSES)) {
        // The source lists more recipients than are parsed; reply-all would silently drop some.
        throw new ToolError('INVALID_ARGUMENT', 'The source message has too many recipients for reply_all.');
      }
      const { to, cc, warnings } = replyRecipients(source, mailbox.self, args.reply_all === true);
      if (to.length === 0) {
        throw new ToolError('INVALID_ARGUMENT', 'The source message has no usable reply address.');
      }
      this.checkRecipientCount(to.length + cc.length);
      if (!source.messageId) {
        warnings.push('The source message has no Message-ID; threading headers are incomplete.');
      }
      let text = body;
      if (args.include_quote) {
        const sender = source.from[0];
        const who = sender ? (sender.name ? `${sender.name} <${sender.address}>` : sender.address) : null;
        const room = this.config.limits.maxDraftBodyLength - body.length - 2;
        const quote = quoteBody(source.text, who, source.date, room);
        if (quote) text = `${body}\n\n${quote}`;
        if (source.text && quote === '') {
          warnings.push(
            'The quote was left out because the reply leaves no room within MAX_DRAFT_BODY_LENGTH.',
          );
        } else if (quote.endsWith('[...]')) {
          warnings.push('The quoted text was shortened to fit the draft size limit.');
        }
      }
      if (text.length > this.config.limits.maxDraftBodyLength) text = body;
      return this.save(
        client,
        mailbox,
        from,
        ctx,
        {
          to,
          cc,
          bcc: [],
          subject: replySubject(source.subject).slice(0, 998),
          text,
          inReplyTo: source.messageId ?? undefined,
          references: replyReferences(source.references, source.inReplyTo, source.messageId),
          warnings,
        },
        progress,
      );
    });
  }

  /**
   * Resolves the drafts folder and, when an idempotency key is given, holds an
   * in-process lock for it and looks for an earlier draft with that key. The
   * fingerprint is a hash of the request, so a repeated request is recognized
   * without recomputing anything from the mailbox.
   */
  private async withKey(
    client: ImapFlow,
    mailbox: Mailbox,
    from: Recipient,
    rawKey: string | undefined,
    request: unknown[],
    create: (ctx: KeyContext) => Promise<DraftResult>,
  ): Promise<DraftResult> {
    const key = rawKey === undefined ? undefined : idempotencyKey(rawKey);
    const folder = await resolveDraftsFolder(client, mailbox.draftsFolder);
    const domain = messageIdDomain(from.address);
    if (key === undefined) {
      return create({
        folder,
        messageId: `<imapmcp.${randomBytes(12).toString('hex')}@${domain}>`,
        hasKey: false,
      });
    }
    const keyHash = createHash('sha256')
      .update(`imap-mcp:v1\u0000${mailbox.user}\u0000${key}`)
      .digest('hex')
      .slice(0, 24);
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex').slice(0, 16);
    // The lock is per mailbox; the stored key format stays the same as in config mode.
    const lockKey = `${mailbox.id}:${keyHash}`;
    if (this.inFlight.has(lockKey)) {
      throw new ToolError('BUSY', 'A request with the same idempotency_key is still in progress.', true);
    }
    this.inFlight.add(lockKey);
    try {
      const existing = await findByKey(client, folder, keyHash);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new ToolError(
            'IDEMPOTENCY_CONFLICT',
            'A different draft was already created with this idempotency_key. Use a new key for new content.',
          );
        }
        return {
          status: 'already_exists',
          saved_as_draft: true,
          drafts_folder: folder,
          uid: existing.uid,
          uidvalidity: existing.uidValidity,
          message_id: existing.messageId,
          to: [],
          cc: [],
          bcc: [],
          subject: existing.subject,
          warnings: ['A draft with this idempotency_key already exists; nothing new was saved.'],
        };
      }
      return await create({
        folder,
        messageId: `<imapmcp.${keyHash}.${fingerprint}@${domain}>`,
        hasKey: true,
      });
    } finally {
      this.inFlight.delete(lockKey);
    }
  }

  private async save(
    client: ImapFlow,
    mailbox: Mailbox,
    from: Recipient,
    ctx: KeyContext,
    d: {
      to: Recipient[];
      cc: Recipient[];
      bcc: Recipient[];
      subject: string;
      text: string;
      inReplyTo?: string | undefined;
      references?: string[] | undefined;
      warnings: string[];
    },
    progress: DraftProgress,
  ): Promise<DraftResult> {
    const raw = await buildDraft({
      from,
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      subject: d.subject,
      text: d.text,
      messageId: ctx.messageId,
      inReplyTo: d.inReplyTo,
      references: d.references,
    });
    if (raw.length > this.config.limits.maxMessageBytes) {
      throw new ToolError('INVALID_ARGUMENT', 'The draft exceeds MAX_MESSAGE_BYTES.');
    }
    // Counted only when an APPEND is actually attempted.
    const release = this.rateLimits.take(mailbox.id);

    // From here on, a failure may leave the draft saved or not. APPEND is
    // never retried here; the error tells the client how to recover.
    let appended;
    progress.state = 'appending';
    try {
      appended = await client.append(ctx.folder, raw, ['\\Draft', '\\Seen'], new Date());
      progress.state = 'settled';
    } catch (err) {
      const e = err as { responseStatus?: unknown; serverResponseCode?: unknown };
      if (e.responseStatus === 'NO' || e.responseStatus === 'BAD' || e.serverResponseCode === 'APPENDLIMIT') {
        // The server answered the APPEND with a refusal: nothing was stored.
        progress.state = 'settled';
        release();
        throw new ToolError('IMAP_ERROR', 'The mail server refused to store the draft.');
      }
      throw ambiguous(ctx.hasKey);
    }
    if (!appended) {
      // ImapFlow returns false only when it didn't send the command: nothing was stored.
      progress.state = 'settled';
      release();
      throw new ToolError('IMAP_ERROR', 'The mail server did not accept the draft.');
    }
    progress.result = {
      status: 'created',
      saved_as_draft: true,
      drafts_folder: ctx.folder,
      uid: appended.uid ?? null,
      uidvalidity: appended.uidValidity !== undefined ? appended.uidValidity.toString() : null,
      message_id: ctx.messageId,
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      subject: d.subject,
      warnings: d.warnings,
    };
    return progress.result;
  }

  /** Enforced here as well as by tool registration: readonly mode never writes. Returns the sender. */
  private requireEnabled(mailbox: Mailbox): Recipient {
    if (this.config.mail.accessMode !== 'drafts') {
      throw new ToolError(
        'DRAFTS_DISABLED',
        'Draft creation is disabled on this server (MAIL_ACCESS_MODE=readonly).',
      );
    }
    if (!mailbox.from) {
      throw new ToolError(
        'DRAFTS_DISABLED',
        'Drafts need a sender address: the IMAP login of this mailbox is not an email address.',
      );
    }
    return mailbox.from;
  }

  private checkRecipientCount(n: number): void {
    const max = this.config.limits.maxDraftRecipients;
    if (n > max) throw new ToolError('INVALID_ARGUMENT', `Too many recipients (${n}); the limit is ${max}.`);
  }

  private subject(value: string): string {
    if (value.length > MAX_SUBJECT_LENGTH || CONTROL.test(value)) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        `subject must be at most ${MAX_SUBJECT_LENGTH} characters on a single line without control characters.`,
      );
    }
    return value.trim();
  }

  private body(value: string): string {
    const max = this.config.limits.maxDraftBodyLength;
    const text = value.replace(/\r\n?/g, '\n').replace(BODY_CONTROL, '');
    if (text.length > max) throw new ToolError('INVALID_ARGUMENT', `body_text exceeds ${max} characters.`);
    return text;
  }
}

function idempotencyKey(value: string): string {
  if (value.length < 1 || value.length > 200 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new ToolError(
      'INVALID_ARGUMENT',
      'idempotency_key must be 1-200 printable ASCII characters without spaces.',
    );
  }
  return value;
}

export function ambiguous(hasKey: boolean): ToolError {
  return new ToolError(
    'AMBIGUOUS_RESULT',
    hasKey
      ? 'The result of saving the draft is unknown. Check the drafts folder, or retry later with the same ' +
          'idempotency_key: a draft the server has stored is then detected instead of saved again.'
      : 'The result of saving the draft is unknown. Check the drafts folder before retrying.',
    true,
  );
}

async function findByKey(
  client: ImapFlow,
  folder: string,
  keyHash: string,
): Promise<{
  uid: number;
  uidValidity: string;
  messageId: string;
  fingerprint: string;
  subject: string;
} | null> {
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    const uids = await client.search({ header: { 'message-id': `imapmcp.${keyHash}.` } }, { uid: true });
    // Only a completed search can prove that no draft exists; anything else fails closed.
    if (!Array.isArray(uids)) {
      throw new ToolError(
        'IMAP_ERROR',
        'The mail server refused the idempotency lookup; nothing was saved.',
        true,
      );
    }
    if (uids.length === 0) return null;
    const uidValidity = client.mailbox ? client.mailbox.uidValidity.toString() : '';
    const msgs = await client.fetchAll(uids.join(','), { uid: true, envelope: true }, { uid: true });
    for (const m of msgs.sort((a, b) => a.uid - b.uid)) {
      const id = m.envelope?.messageId ?? '';
      const match = new RegExp(`^<imapmcp\\.${keyHash}\\.([0-9a-f]{16})@`).exec(id);
      if (match) {
        return {
          uid: m.uid,
          uidValidity,
          messageId: id,
          fingerprint: match[1]!,
          subject: m.envelope?.subject ?? '',
        };
      }
    }
    return null;
  } finally {
    lock.release();
  }
}

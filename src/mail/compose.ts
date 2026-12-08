import { domainToASCII } from 'node:url';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { Recipient } from './address.js';

export interface DraftContent {
  from: Recipient;
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
  subject: string;
  text: string;
  messageId: string;
  inReplyTo?: string | undefined;
  references?: string[] | undefined;
  date?: Date | undefined;
}

const fmt = (r: Recipient) => (r.name ? { name: r.name, address: r.address } : r.address);

/**
 * Builds a RFC 5322 message for a draft. Only plain text is used: no
 * attachments, no HTML, no custom headers, and file/URL access is disabled.
 * Bcc is kept in the draft so the user still sees it when they open it.
 */
export async function buildDraft(content: DraftContent): Promise<Buffer> {
  const composer = new MailComposer({
    from: fmt(content.from),
    to: content.to.map(fmt),
    cc: content.cc.length > 0 ? content.cc.map(fmt) : undefined,
    bcc: content.bcc.length > 0 ? content.bcc.map(fmt) : undefined,
    subject: content.subject,
    text: content.text,
    messageId: content.messageId,
    inReplyTo: content.inReplyTo,
    references: content.references && content.references.length > 0 ? content.references : undefined,
    date: content.date ?? new Date(),
    disableFileAccess: true,
    disableUrlAccess: true,
    newline: '\r\n',
  });
  const node = composer.compile();
  node.keepBcc = true;
  return node.build();
}

/** ASCII domain used for generated Message-IDs. */
export function messageIdDomain(fromAddress: string): string {
  const domain = fromAddress.slice(fromAddress.lastIndexOf('@') + 1).toLowerCase();
  return domainToASCII(domain) || 'imap-mcp.invalid';
}

/** Builds the reply subject: adds one `Re: ` unless the subject already starts with it. */
export function replySubject(subject: string | null): string {
  const s = (subject ?? '').trim();
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`.trim();
}

/** References for a reply: the source's chain plus its Message-ID, capped (first id kept). */
export function replyReferences(
  sourceRefs: string[],
  sourceInReplyTo: string | null,
  sourceId: string | null,
): string[] {
  const chain = sourceRefs.length > 0 ? [...sourceRefs] : sourceInReplyTo ? [sourceInReplyTo] : [];
  if (sourceId) chain.push(sourceId);
  const unique = chain.filter((id, i) => chain.indexOf(id) === i);
  const max = 20;
  return unique.length <= max ? unique : [unique[0]!, ...unique.slice(unique.length - (max - 1))];
}

/** Plain-text quote of the source body, `> ` prefixed. */
export function quoteBody(text: string, from: string | null, date: string | null, maxLength: number): string {
  if (maxLength <= 0) return '';
  const header = `On ${date ?? 'an unknown date'}, ${from ?? 'the sender'} wrote:`;
  const quoted = text
    .trimEnd()
    .split('\n')
    .map((l) => (l.length > 0 ? `> ${l}` : '>'))
    .join('\n');
  const full = `${header}\n${quoted}`;
  if (full.length <= maxLength) return full;
  const marker = '\n> [...]';
  if (maxLength <= marker.length) return '';
  return full.slice(0, maxLength - marker.length) + marker;
}

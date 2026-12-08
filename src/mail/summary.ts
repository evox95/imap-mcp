import type { FetchMessageObject, MessageAddressObject, MessageStructureObject } from 'imapflow';

export interface Address {
  name: string | null;
  address: string | null;
}

export interface MessageSummary {
  uid: number;
  uidvalidity: string;
  folder: string;
  message_id: string | null;
  subject: string | null;
  from: Address[];
  to: Address[];
  cc: Address[];
  date: string | null;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
  size: number | null;
  has_attachments: boolean | null;
}

// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_TAB_LF = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Removes control characters that have no place in returned text (keeps tab and newline). */
export function cleanText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(CONTROL_EXCEPT_TAB_LF, '');
}

/** Single-line variant for header values. */
export function cleanLine(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  return cleanText(value)
    .replace(/[\n\t]+/g, ' ')
    .trim();
}

/** Upper bounds on header-derived metadata, so one message can't fill a whole response. */
export const MAX_ADDRESSES = 100;
export const MAX_FIELD_LENGTH = 998;

/** Single-line value capped at MAX_FIELD_LENGTH. */
export function capLine(value: string | undefined | null): string | null {
  const v = cleanLine(value);
  return v === null ? null : v.slice(0, MAX_FIELD_LENGTH);
}

export function toAddresses(list: MessageAddressObject[] | undefined): Address[] {
  return (list ?? []).slice(0, MAX_ADDRESSES).map((a) => ({
    name: capLine(a.name) || null,
    address: capLine(a.address) || null,
  }));
}

/**
 * Decides from BODYSTRUCTURE whether a message carries attachments: a part with
 * `Content-Disposition: attachment`, or a non-text leaf part with a file name.
 */
export function hasAttachments(node: MessageStructureObject | undefined): boolean | null {
  if (!node) return null;
  const walk = (n: MessageStructureObject): boolean => {
    // An attached container (for example a forwarded multipart) counts as an attachment.
    if ((n.disposition ?? '').toLowerCase() === 'attachment') return true;
    if (n.childNodes && n.childNodes.length > 0) return n.childNodes.some(walk);
    const type = (n.type ?? '').toLowerCase();
    const named = Boolean(n.dispositionParameters?.filename ?? n.parameters?.name);
    if (type === 'message/rfc822') return true;
    return named && !type.startsWith('text/');
  };
  return walk(node);
}

export function toSummary(msg: FetchMessageObject, folder: string, uidValidity: string): MessageSummary {
  const env = msg.envelope;
  const flags = msg.flags ?? new Set<string>();
  const rawDate = env?.date ?? msg.internalDate;
  const date = typeof rawDate === 'string' ? new Date(rawDate) : rawDate;
  return {
    uid: msg.uid,
    uidvalidity: uidValidity,
    folder,
    message_id: capLine(env?.messageId) || null,
    subject: capLine(env?.subject),
    from: toAddresses(env?.from),
    to: toAddresses(env?.to),
    cc: toAddresses(env?.cc),
    date: date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    answered: flags.has('\\Answered'),
    draft: flags.has('\\Draft'),
    size: typeof msg.size === 'number' ? msg.size : null,
    has_attachments: hasAttachments(msg.bodyStructure),
  };
}

/** Finds whether the readable body is plain text or comes from an HTML-only part. */
export function bodySource(node: MessageStructureObject | undefined): 'plain' | 'html' | 'none' {
  if (!node) return 'none';
  let html = false;
  const walk = (n: MessageStructureObject): boolean => {
    // Attached parts, including attached containers, never provide the body.
    if ((n.disposition ?? '').toLowerCase() === 'attachment') return false;
    if (n.childNodes && n.childNodes.length > 0) return n.childNodes.some(walk);
    const type = (n.type ?? '').toLowerCase();
    if (type === 'text/plain') return true;
    if (type === 'text/html') html = true;
    return false;
  };
  if (walk(node)) return 'plain';
  return html ? 'html' : 'none';
}

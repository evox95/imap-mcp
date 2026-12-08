import PostalMime, { type Address as PmAddress, type Email } from 'postal-mime';
import { htmlToText } from './html.js';
import { capLine, cleanText, MAX_ADDRESSES, type Address } from './summary.js';

export interface ParsedAttachment {
  filename: string | null;
  mime_type: string;
  size: number;
  disposition: string | null;
  content_id: string | null;
}

export interface ParsedMessage {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  subject: string | null;
  date: string | null;
  from: Address[];
  sender: Address[];
  replyTo: Address[];
  to: Address[];
  cc: Address[];
  bcc: Address[];
  text: string;
  attachments: ParsedAttachment[];
  errors: string[];
}

/** Limits passed to postal-mime; the raw size is bounded before parsing. */
const PARSE_LIMITS = {
  maxNestingDepth: 50,
  maxHeadersSize: 512 * 1024,
  maxPartCount: 1000,
  maxRfc822NestingDepth: 3,
  maxForwardedAddresses: 1000,
} as const;

const MAX_REFERENCES = 100;

function flatten(list: PmAddress[] | PmAddress | undefined): Address[] {
  const items = list === undefined ? [] : Array.isArray(list) ? list : [list];
  const out: Address[] = [];
  for (const a of items) {
    if ('group' in a && Array.isArray(a.group)) {
      for (const m of a.group)
        out.push({ name: capLine(m.name) || null, address: capLine(m.address) || null });
    } else if ('address' in a) {
      out.push({ name: capLine(a.name) || null, address: capLine(a.address) || null });
    }
    if (out.length >= MAX_ADDRESSES) break;
  }
  return out.slice(0, MAX_ADDRESSES);
}

/** Extracts `<id>` tokens from a References / In-Reply-To value. */
export function messageIds(value: string | undefined | null): string[] {
  if (!value) return [];
  // \s doesn't cover every control character; drop ids that contain any, and cap length.
  return (
    (value.match(/<[^<>\s]{1,995}>/g) ?? [])
      // eslint-disable-next-line no-control-regex
      .filter((id) => !/[\u0000-\u001f\u007f-\u009f]/.test(id))
      .slice(0, MAX_REFERENCES)
  );
}

/**
 * Parses a raw RFC 5322 message with bounded resources. Never throws: a parse
 * failure is reported in `errors` with an empty body.
 */
export async function parseMessage(raw: Buffer): Promise<ParsedMessage> {
  let email: Email;
  try {
    email = await PostalMime.parse(raw, { ...PARSE_LIMITS, attachmentEncoding: 'arraybuffer' });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return {
      messageId: null,
      inReplyTo: null,
      references: [],
      subject: null,
      date: null,
      from: [],
      sender: [],
      replyTo: [],
      to: [],
      cc: [],
      bcc: [],
      text: '',
      attachments: [],
      errors: [`The message could not be parsed${typeof code === 'string' ? ` (${code})` : ''}.`],
    };
  }
  const attachments: ParsedAttachment[] = email.attachments.map((a) => {
    const content = a.content as ArrayBuffer | Uint8Array | string;
    const size =
      typeof content === 'string'
        ? Buffer.byteLength(content)
        : (content as ArrayBuffer | Uint8Array).byteLength;
    return {
      filename: capLine(a.filename) || null,
      mime_type: capLine(a.mimeType) || 'application/octet-stream',
      size,
      disposition: capLine(a.disposition) || null,
      content_id: capLine(a.contentId) || null,
    };
  });
  const date = email.date ? new Date(email.date) : null;
  return {
    messageId: messageIds(email.messageId)[0] ?? null,
    inReplyTo: messageIds(email.inReplyTo)[0] ?? null,
    references: messageIds(email.references),
    subject: capLine(email.subject),
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : null,
    from: flatten(email.from),
    sender: flatten(email.sender),
    replyTo: flatten(email.replyTo),
    to: flatten(email.to),
    cc: flatten(email.cc),
    bcc: flatten(email.bcc),
    // postal-mime derives text from HTML only when a message has both kinds of parts.
    text: cleanText(email.text ?? (email.html ? htmlToText(email.html) : '')),
    attachments,
    errors: [],
  };
}

/**
 * Truncates text to `max` UTF-16 code units without splitting a surrogate pair.
 */
export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

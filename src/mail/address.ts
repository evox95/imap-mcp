import { domainToASCII } from 'node:url';
import { isPlainEmail } from '../config.js';
import { ToolError } from '../errors.js';
import type { Address } from './summary.js';

export interface Recipient {
  name: string | null;
  address: string;
}

const MAX_NAME_LENGTH = 200;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Parses one recipient given as `user@example.com` or `Display Name <user@example.com>`.
 * Exactly one address per entry; groups, comments and line breaks are rejected,
 * which rules out header injection through addresses.
 */
export function parseRecipient(input: string): Recipient {
  const invalid = () => new ToolError('INVALID_ARGUMENT', 'Invalid email address in the recipient list.');
  if (CONTROL.test(input) || input.length > 320) throw invalid();
  const value = input.trim();
  let name: string | null = null;
  let address: string;
  const angle = /^(.*)<([^<>]+)>$/.exec(value);
  if (angle) {
    name =
      angle[1]!
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .trim() || null;
    address = angle[2]!.trim();
    if (name !== null && (name.length > MAX_NAME_LENGTH || /[<>"\\]/.test(name))) throw invalid();
  } else {
    address = value;
  }
  if (!isPlainEmail(address)) throw invalid();
  return { name, address };
}

export function normalizeAddress(address: string): string {
  const at = address.lastIndexOf('@');
  const domain = domainToASCII(address.slice(at + 1).toLowerCase()) || address.slice(at + 1).toLowerCase();
  return `${address.slice(0, at).toLowerCase()}@${domain}`;
}

/** Removes duplicates (case-insensitive) and any address in `exclude`, keeping order. */
export function dedupe(list: Recipient[], exclude: Set<string> = new Set()): Recipient[] {
  const seen = new Set(exclude);
  const out: Recipient[] = [];
  for (const r of list) {
    const key = normalizeAddress(r.address);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** Converts parsed header addresses to recipients, dropping entries without a valid address. */
export function usable(list: Address[]): { recipients: Recipient[]; dropped: number } {
  const recipients: Recipient[] = [];
  let dropped = 0;
  for (const a of list) {
    if (a.address && isPlainEmail(a.address)) {
      recipients.push({
        name: a.name && !CONTROL.test(a.name) ? a.name.slice(0, MAX_NAME_LENGTH) : null,
        address: a.address,
      });
    } else {
      dropped++;
    }
  }
  return { recipients, dropped };
}

export interface ReplyRecipients {
  to: Recipient[];
  cc: Recipient[];
  warnings: string[];
}

/**
 * Computes reply recipients from the source message headers.
 *
 * - Reply goes to Reply-To when present, otherwise to From.
 * - When the source was sent by this mailbox (From is one of our identities),
 *   the reply goes to the original To recipients instead.
 * - reply_all adds the original To and Cc as Cc.
 * - Our own identities and duplicates are removed. Bcc is never used.
 */
export function replyRecipients(
  source: { from: Address[]; replyTo: Address[]; to: Address[]; cc: Address[] },
  selfAddresses: Set<string>,
  replyAll: boolean,
): ReplyRecipients {
  const warnings: string[] = [];
  const isSelf = (r: Recipient) => selfAddresses.has(normalizeAddress(r.address));
  const from = usable(source.from).recipients;
  const replyTo = usable(source.replyTo).recipients;
  const origTo = usable(source.to);
  const origCc = usable(source.cc);
  let primary = replyTo.length > 0 ? replyTo : from;
  const fromSelf = from.length > 0 && from.every(isSelf);
  if (fromSelf && replyTo.length === 0) primary = origTo.recipients;
  const to = dedupe(primary, selfAddresses);
  let cc: Recipient[] = [];
  if (replyAll) {
    const exclude = new Set([...selfAddresses, ...to.map((r) => normalizeAddress(r.address))]);
    cc = dedupe([...origTo.recipients, ...origCc.recipients], exclude);
    if (origTo.dropped + origCc.dropped > 0) {
      warnings.push('Some original recipients had no valid address and were left out.');
    }
  }
  return { to, cc, warnings };
}

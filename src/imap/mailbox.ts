import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import type { Config, TlsMode } from '../config.js';
import { isPlainEmail } from '../config.js';
import { ToolError } from '../errors.js';
import { normalizeAddress, type Recipient } from '../mail/address.js';
import { isInbox } from './folders.js';

/** One IMAP mailbox and how to reach it, for the duration of one request. */
export interface Mailbox {
  /**
   * Short id for logs and per-mailbox limits. Keyed with a random per-process
   * secret, so it can't be matched against guessed hosts or logins.
   */
  id: string;
  /** Host name as configured or requested. */
  host: string;
  /**
   * Address to connect to. Null for a request mailbox until `resolveMailbox`
   * has checked its DNS answer; that happens inside the request limits.
   */
  connectHost: string | null;
  /** Name for SNI and certificate verification; undefined means "verify against the connect address". */
  servername: string | undefined;
  port: number;
  tlsMode: TlsMode;
  user: string;
  password: string;
  draftsFolder: string | undefined;
  /** Sender of drafts, or null when drafts can't be created for this mailbox. */
  from: Recipient | null;
  /** Addresses of this mailbox, excluded from reply-all recipients. */
  self: Set<string>;
}

/** Thrown for unusable mailbox headers; the message names headers, never values. */
export class MailboxHeaderError extends Error {
  constructor(
    readonly status: 400 | 403,
    message: string,
  ) {
    super(message);
    this.name = 'MailboxHeaderError';
  }
}

const ID_KEY = randomBytes(32);

function mailboxId(host: string, port: number, user: string): string {
  return createHmac('sha256', ID_KEY).update(`${host}\u0000${port}\u0000${user}`).digest('hex').slice(0, 16);
}

function selfAddresses(addresses: (string | undefined)[]): Set<string> {
  return new Set(
    addresses.filter((a): a is string => a !== undefined && isPlainEmail(a)).map(normalizeAddress),
  );
}

/** The mailbox of IMAP_CREDENTIALS_SOURCE=config. */
export function mailboxFromConfig(config: Config): Mailbox {
  const { imap, mail } = config;
  if (!imap.host || !imap.user || !imap.password) throw new Error('No mailbox is configured');
  return {
    id: mailboxId(imap.host, imap.port, imap.user),
    host: imap.host,
    connectHost: imap.host,
    // Exactly as configured: IMAP_TLS_SERVERNAME, or verification against IMAP_HOST.
    servername: imap.servername,
    port: imap.port,
    tlsMode: imap.tlsMode,
    user: imap.user,
    password: imap.password,
    draftsFolder: mail.draftsFolder,
    from: mail.fromAddress ? { name: mail.fromName ?? null, address: mail.fromAddress } : null,
    self: selfAddresses([mail.fromAddress, ...mail.senderAliases, imap.user]),
  };
}

// IPv4 ranges a request mailbox must not reach unless explicitly allowed.
const PRIVATE_V4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE_V4.addSubnet(net, prefix, 'ipv4');
}

// IPv6 is checked fail-closed: only global unicast (2000::/3) is public, minus
// special-purpose blocks inside it. Everything else (loopback, ULA, link- and
// site-local, multicast, NAT64, discard, future reservations) is refused.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const SPECIAL_V6 = new BlockList();
for (const [net, prefix] of [
  ['2001::', 23], // IETF protocol assignments, incl. Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
] as const) {
  SPECIAL_V6.addSubnet(net, prefix, 'ipv6');
}

/**
 * The IPv4 address inside an IPv4-mapped IPv6 address (::ffff:0:0/96), in any
 * spelling (::ffff:8.8.8.8, ::ffff:808:808, 0:0:0:0:0:ffff:8.8.8.8), or null.
 */
function mappedIPv4(address: string): string | null {
  // The WHATWG URL parser serializes IPv6 canonically: mapped forms become ::ffff:hhhh:hhhh.
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!m) return null;
  const hi = parseInt(m[1]!, 16);
  const lo = parseInt(m[2]!, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * True for every address that isn't plainly public: loopback, private,
 * link-local, CGNAT, multicast, documentation, reserved and unspecified IPv4;
 * any IPv6 outside global unicast or in a special-purpose block; and IPv4
 * embedded in IPv6 when the embedded address is not public.
 */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return PRIVATE_V4.check(address, 'ipv4');
  if (family === 6) {
    const v4 = mappedIPv4(address);
    if (v4 !== null) return PRIVATE_V4.check(v4, 'ipv4');
    if (!GLOBAL_V6.check(address, 'ipv6')) return true;
    return SPECIAL_V6.check(address, 'ipv6');
  }
  return true;
}

/** Exact host names and IPs, or `*.domain` patterns that match any subdomain (not the domain itself). */
export function hostAllowed(host: string, patterns: string[]): boolean {
  return patterns.some((p) =>
    p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p,
  );
}

/** Request headers with every value kept separately (Node's `headersDistinct`). */
type Headers = Record<string, string[] | undefined>;

function header(headers: Headers, name: string, maxLength: number, required: boolean): string | undefined {
  const values = headers[name] ?? [];
  // Node joins repeated x- headers into one string; headersDistinct keeps them apart so a repeat is caught.
  if (values.length > 1) throw new MailboxHeaderError(400, `Header ${name} must be sent once.`);
  const raw = values[0];
  if (raw === undefined || raw === '') {
    if (required) throw new MailboxHeaderError(400, `Header ${name} is required.`);
    return undefined;
  }
  if (raw.length > maxLength || !/^[\x20-\x7e]+$/.test(raw)) {
    throw new MailboxHeaderError(400, `Header ${name} is invalid.`);
  }
  return raw;
}

/** Strict base64 (canonical padding) of strict UTF-8, or null. */
function decodeBase64Utf8(encoded: string): string | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return null;
  try {
    // ignoreBOM keeps a leading U+FEFF that is part of the password.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Parses the mailbox of IMAP_CREDENTIALS_SOURCE=request from the X-IMAP-*
 * headers and checks it against the host and port allowlists. No network
 * access: DNS is resolved later by `resolveMailbox`, within the request limits.
 */
export function mailboxFromHeaders(config: Config, headers: Headers): Mailbox {
  const { imap, mail } = config;
  const rawHost = header(headers, 'x-imap-host', 253, true)!.trim().replace(/\.$/, '');
  const host = isIP(rawHost) ? rawHost : domainToASCII(rawHost.toLowerCase());
  if (!host) throw new MailboxHeaderError(400, 'Header x-imap-host is invalid.');
  if (!hostAllowed(host, imap.allowedHosts)) {
    throw new MailboxHeaderError(403, 'The IMAP host in x-imap-host is not allowed (IMAP_ALLOWED_HOSTS).');
  }

  const tlsHeader = header(headers, 'x-imap-tls-mode', 16, false)?.toLowerCase();
  if (tlsHeader !== undefined && tlsHeader !== 'implicit' && tlsHeader !== 'starttls') {
    throw new MailboxHeaderError(400, 'Header x-imap-tls-mode must be implicit or starttls.');
  }
  const tlsMode: TlsMode = (tlsHeader as TlsMode | undefined) ?? imap.tlsMode;
  const portHeader = header(headers, 'x-imap-port', 5, false);
  if (portHeader !== undefined && !/^\d{1,5}$/.test(portHeader)) {
    throw new MailboxHeaderError(400, 'Header x-imap-port is invalid.');
  }
  const port = portHeader !== undefined ? Number(portHeader) : tlsMode === 'implicit' ? 993 : 143;
  if (!imap.allowedPorts.includes(port)) {
    throw new MailboxHeaderError(403, 'The IMAP port is not allowed (IMAP_ALLOWED_PORTS).');
  }

  const user = header(headers, 'x-imap-user', 320, true)!;
  const plain = header(headers, 'x-imap-password', 1024, false);
  const encoded = header(headers, 'x-imap-password-base64', 1400, false);
  if ((plain === undefined) === (encoded === undefined)) {
    throw new MailboxHeaderError(
      400,
      'Send exactly one of the headers x-imap-password and x-imap-password-base64.',
    );
  }
  let password = plain;
  if (encoded !== undefined) {
    const decoded = decodeBase64Utf8(encoded);
    // eslint-disable-next-line no-control-regex
    if (decoded === null || decoded.length === 0 || /[\u0000-\u001f\u007f]/.test(decoded)) {
      throw new MailboxHeaderError(
        400,
        'Header x-imap-password-base64 must be canonical base64 of a UTF-8 password without control characters.',
      );
    }
    password = decoded;
  }

  const draftsFolder = header(headers, 'x-imap-drafts-folder', 1000, false);
  if (draftsFolder !== undefined && (/[*%]/.test(draftsFolder) || isInbox(draftsFolder))) {
    throw new MailboxHeaderError(
      400,
      'Header x-imap-drafts-folder is invalid (wildcards and INBOX are not allowed).',
    );
  }
  const fromName = header(headers, 'x-mail-from-name', 200, false);
  if (fromName !== undefined && /[<>"\\]/.test(fromName)) {
    throw new MailboxHeaderError(400, 'Header x-mail-from-name contains characters that are not allowed.');
  }

  return {
    id: mailboxId(host, port, user),
    host,
    connectHost: null,
    servername: isIP(host) ? undefined : host,
    port,
    tlsMode,
    user,
    password: password!,
    draftsFolder: draftsFolder ?? mail.draftsFolder,
    // The login is the sender; drafts need a login that is an email address.
    from: isPlainEmail(user) ? { name: fromName ?? mail.fromName ?? null, address: user } : null,
    self: selfAddresses([user]),
  };
}

export type Resolver = (host: string) => Promise<string[]>;

// IPv4 first: one address is used, and IPv6 is more often unreachable from containers.
const systemResolver: Resolver = async (h) =>
  (await lookup(h, { all: true, order: 'ipv4first' })).map((a) => a.address);

/**
 * Resolves a request mailbox's host once and checks every answer: unless
 * private addresses are allowed, any non-public address refuses the mailbox.
 * The connection then goes to the checked address and the certificate is
 * verified against the host name, so a second DNS answer can't redirect it.
 * Called inside the request limits (concurrency, queue, deadline).
 */
export async function resolveMailbox(
  config: Config,
  mailbox: Mailbox,
  resolve: Resolver = systemResolver,
): Promise<Mailbox> {
  if (mailbox.connectHost !== null) return mailbox;
  let addresses: string[];
  try {
    addresses = isIP(mailbox.host) ? [mailbox.host] : await resolve(mailbox.host);
  } catch {
    throw new ToolError('IMAP_UNAVAILABLE', 'The IMAP host could not be resolved.', true);
  }
  if (addresses.length === 0)
    throw new ToolError('IMAP_UNAVAILABLE', 'The IMAP host could not be resolved.', true);
  if (!config.imap.allowPrivateAddresses && addresses.some(isPrivateAddress)) {
    throw new ToolError(
      'IMAP_HOST_NOT_ALLOWED',
      'The IMAP host resolves to a private, local or reserved address, which is not allowed (IMAP_ALLOW_PRIVATE_ADDRESSES).',
    );
  }
  return { ...mailbox, connectHost: addresses[0]! };
}

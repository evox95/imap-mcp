import { readFileSync } from 'node:fs';
import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import type { Config } from '../config.js';
import { toToolError } from '../errors.js';
import { VERSION } from '../version.js';
import type { Mailbox } from './mailbox.js';

const LOGOUT_GRACE_MS = 2_000;

export type ImapSessionFactory = <T>(
  signal: AbortSignal,
  mailbox: Mailbox,
  fn: (client: ImapFlow) => Promise<T>,
) => Promise<T>;

/**
 * Returns a function that runs `fn` on a fresh, authenticated IMAP connection
 * and always closes it afterwards. When `signal` aborts (timeout, shutdown),
 * the socket is destroyed immediately so pending IMAP commands fail and all
 * resources, including mailbox locks, are released.
 */
export function createSessionFactory(config: Config): ImapSessionFactory {
  const ca = config.imap.caFile ? readFileSync(config.imap.caFile) : undefined;
  // An oversized literal fails the connection instead of being buffered.
  const maxLiteralSize = config.limits.maxMessageBytes + 64 * 1024;
  const base: ImapFlowOptions = {
    clientInfo: { name: 'imap-mcp', version: VERSION },
    // Never log raw IMAP traffic: it contains credentials and message content.
    logger: false,
    logRaw: false,
    emitLogs: false,
    disableAutoIdle: true,
    connectionTimeout: config.limits.connectionTimeoutMs,
    greetingTimeout: config.limits.connectionTimeoutMs,
    socketTimeout: config.limits.requestTimeoutMs + 5_000,
    maxLiteralSize,
    maxResponseSize: maxLiteralSize + 1024 * 1024,
    maxLockHoldTime: false,
  };

  return async (signal, mailbox, fn) => {
    if (signal.aborted) throw signal.reason;
    const client = new ImapFlow({
      ...base,
      host: mailbox.connectHost ?? mailbox.host,
      port: mailbox.port,
      secure: mailbox.tlsMode === 'implicit',
      doSTARTTLS: mailbox.tlsMode === 'starttls' ? true : undefined,
      // The certificate is checked against this name, also when connecting to a resolved address.
      servername: mailbox.servername,
      auth: { user: mailbox.user, pass: mailbox.password },
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(ca ? { ca } : {}) },
    });
    // ImapFlow emits 'error' for socket-level failures; without a listener the
    // process would crash. The failure also rejects the pending command.
    client.on('error', () => {});
    const onAbort = () => client.close();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await client.connect();
      return await fn(client);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      throw toToolError(err);
    } finally {
      // The abort handler stays attached until cleanup ends, so a deadline
      // that passes during LOGOUT still closes the socket at once.
      if (signal.aborted) client.close();
      else await closeQuietly(client);
      signal.removeEventListener('abort', onAbort);
    }
  };
}

async function closeQuietly(client: ImapFlow): Promise<void> {
  if (!client.usable) {
    client.close();
    return;
  }
  const timer = setTimeout(() => client.close(), LOGOUT_GRACE_MS);
  try {
    await client.logout();
  } catch {
    client.close();
  } finally {
    clearTimeout(timer);
  }
}

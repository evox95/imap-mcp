import { isIP } from 'node:net';
import type { ImapFlow } from 'imapflow';
import type { Config } from './config.js';
import { createSessionFactory, type ImapSessionFactory } from './imap/session.js';
import { ToolError } from './errors.js';
import { Limiter } from './limiter.js';
import type { Logger } from './logger.js';
import { DraftService } from './mail/drafts.js';
import { MailReader } from './mail/reader.js';
import { DraftRateLimits } from './ratelimit.js';
import { mailboxFromConfig, resolveMailbox, type Mailbox } from './imap/mailbox.js';

const READY_CACHE_MS = 30_000;

/** Long-lived services shared by all transports and requests. */
export class App {
  readonly limiter: Limiter;
  readonly reader: MailReader;
  readonly drafts: DraftService;
  /** The configured mailbox (IMAP_CREDENTIALS_SOURCE=config), or null in request mode. */
  readonly configuredMailbox: Mailbox | null;
  private readonly session: ImapSessionFactory;
  private readyCache: { at: number; ok: boolean; pending?: Promise<boolean> } = { at: 0, ok: false };
  private shuttingDown = false;
  private pendingLookups = 0;
  private readonly shutdownController = new AbortController();

  constructor(
    readonly config: Config,
    readonly logger: Logger,
    session?: ImapSessionFactory,
    private readonly resolve: (config: Config, mailbox: Mailbox) => Promise<Mailbox> = resolveMailbox,
  ) {
    this.limiter = new Limiter(
      config.limits.maxConcurrentRequests,
      config.limits.maxQueuedRequests,
      config.limits.requestTimeoutMs,
    );
    this.session = session ?? createSessionFactory(config);
    this.reader = new MailReader(config);
    this.drafts = new DraftService(config, this.reader, new DraftRateLimits(config.limits.maxDraftsPerHour));
    this.configuredMailbox = config.imap.credentialsSource === 'config' ? mailboxFromConfig(config) : null;
  }

  /** Runs `fn` on its own IMAP connection, within the concurrency, queue and time limits. */
  withImap<T>(mailbox: Mailbox, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    return this.limiter.run(async (signal) => {
      const combined = AbortSignal.any([signal, this.shutdownController.signal]);
      // DNS for request mailboxes runs here, so it counts against the same limits as IMAP work.
      const target = await this.resolveBounded(mailbox, combined);
      return this.session(combined, target, fn);
    });
  }

  /**
   * Resolves a request mailbox within the deadline. A system lookup can't be
   * cancelled, so a timed-out one is left to finish on its own; the number of
   * such lookups is capped, so stalled DNS can't hold request slots or pile up.
   */
  private async resolveBounded(mailbox: Mailbox, signal: AbortSignal): Promise<Mailbox> {
    if (mailbox.connectHost !== null) return mailbox;
    // An IP literal needs no DNS; it is still checked against the address rules.
    if (isIP(mailbox.host)) return this.resolve(this.config, mailbox);
    if (this.pendingLookups >= this.config.limits.maxConcurrentRequests) {
      throw new ToolError('BUSY', 'Too many DNS lookups are pending. Retry later.', true);
    }
    this.pendingLookups++;
    const lookup = this.resolve(this.config, mailbox);
    const done = () => {
      this.pendingLookups--;
    };
    lookup.then(done, done);
    return new Promise<Mailbox>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      lookup.then(
        (m) => {
          signal.removeEventListener('abort', onAbort);
          resolve(m);
        },
        (e) => {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  }

  /**
   * IMAP login check, cached so probes cannot hammer the mail server. In
   * request mode there is no mailbox to check, so readiness means the process
   * accepts requests.
   */
  async ready(): Promise<boolean> {
    if (this.shuttingDown) return false;
    const mailbox = this.configuredMailbox;
    if (!mailbox) return true;
    const now = Date.now();
    if (this.readyCache.pending) return this.readyCache.pending;
    if (now - this.readyCache.at < READY_CACHE_MS) return this.readyCache.ok;
    const pending = this.withImap(mailbox, async () => true).catch(() => false);
    this.readyCache.pending = pending;
    const ok = await pending;
    this.readyCache = { at: Date.now(), ok };
    return ok;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** Waits for in-flight operations, then aborts whatever is still running. */
  async shutdown(graceMs: number): Promise<void> {
    this.shuttingDown = true;
    const deadline = Date.now() + graceMs;
    while (this.limiter.inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    this.shutdownController.abort(new ToolError('IMAP_UNAVAILABLE', 'The server is shutting down.', true));
  }
}

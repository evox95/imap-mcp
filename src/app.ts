import type { ImapFlow } from 'imapflow';
import type { Config } from './config.js';
import { createSessionFactory, type ImapSessionFactory } from './imap/session.js';
import { ToolError } from './errors.js';
import { Limiter } from './limiter.js';
import type { Logger } from './logger.js';
import { DraftService } from './mail/drafts.js';
import { MailReader } from './mail/reader.js';
import { SlidingWindowLimit } from './ratelimit.js';

const READY_CACHE_MS = 30_000;

/** Long-lived services shared by all transports and requests. */
export class App {
  readonly limiter: Limiter;
  readonly reader: MailReader;
  readonly drafts: DraftService;
  private readonly session: ImapSessionFactory;
  private readyCache: { at: number; ok: boolean; pending?: Promise<boolean> } = { at: 0, ok: false };
  private shuttingDown = false;
  private readonly shutdownController = new AbortController();

  constructor(
    readonly config: Config,
    readonly logger: Logger,
    session?: ImapSessionFactory,
  ) {
    this.limiter = new Limiter(
      config.limits.maxConcurrentRequests,
      config.limits.maxQueuedRequests,
      config.limits.requestTimeoutMs,
    );
    this.session = session ?? createSessionFactory(config);
    this.reader = new MailReader(config);
    this.drafts = new DraftService(
      config,
      this.reader,
      new SlidingWindowLimit(config.limits.maxDraftsPerHour, 3_600_000),
    );
  }

  /** Runs `fn` on its own IMAP connection, within the concurrency, queue and time limits. */
  withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    return this.limiter.run((signal) => {
      const combined = AbortSignal.any([signal, this.shutdownController.signal]);
      return this.session(combined, fn);
    });
  }

  /** IMAP login check, cached so probes cannot hammer the mail server. */
  async ready(): Promise<boolean> {
    if (this.shuttingDown) return false;
    const now = Date.now();
    if (this.readyCache.pending) return this.readyCache.pending;
    if (now - this.readyCache.at < READY_CACHE_MS) return this.readyCache.ok;
    const pending = this.withImap(async () => true).catch(() => false);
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

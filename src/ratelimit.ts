import { ToolError } from './errors.js';

/**
 * In-memory sliding-window counter. It resets when the process restarts; this
 * is documented, and an upstream gateway can add a durable limit if needed.
 */
export class SlidingWindowLimit {
  private readonly hits: number[] = [];

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when no unit is held within the window, so the window can be dropped. */
  idle(): boolean {
    const t = this.now();
    while (this.hits.length > 0 && this.hits[0]! <= t - this.windowMs) this.hits.shift();
    return this.hits.length === 0;
  }

  /** Reserves one unit or throws RATE_LIMITED. Returns a function that gives the unit back. */
  take(): () => void {
    const t = this.now();
    while (this.hits.length > 0 && this.hits[0]! <= t - this.windowMs) this.hits.shift();
    if (this.hits.length >= this.max) {
      throw new ToolError(
        'RATE_LIMITED',
        `Draft limit reached (${this.max} per hour). Try again later.`,
        true,
      );
    }
    this.hits.push(t);
    return () => {
      const i = this.hits.lastIndexOf(t);
      if (i >= 0) this.hits.splice(i, 1);
    };
  }
}

/**
 * One sliding window per mailbox. Only idle windows are dropped to make room;
 * when every tracked mailbox is active, new mailboxes are refused rather than
 * resetting someone else's count.
 */
export class DraftRateLimits {
  private readonly windows = new Map<string, SlidingWindowLimit>();

  constructor(
    private readonly max: number,
    private readonly maxMailboxes = 10_000,
  ) {}

  /** Reserves one draft for the mailbox or throws RATE_LIMITED; returns a function that gives it back. */
  take(mailboxId: string): () => void {
    let w = this.windows.get(mailboxId);
    if (!w) {
      if (this.windows.size >= this.maxMailboxes) {
        for (const [id, win] of this.windows) if (win.idle()) this.windows.delete(id);
        if (this.windows.size >= this.maxMailboxes) {
          throw new ToolError(
            'RATE_LIMITED',
            'Too many mailboxes are creating drafts right now. Try again later.',
            true,
          );
        }
      }
      w = new SlidingWindowLimit(this.max, 3_600_000);
      this.windows.set(mailboxId, w);
    }
    return w.take();
  }
}

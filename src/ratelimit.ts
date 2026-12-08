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

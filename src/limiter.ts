import { ToolError } from './errors.js';

/**
 * Caps concurrent operations and the number of callers waiting for a slot.
 * Each operation gets an AbortSignal that fires when the overall deadline
 * (queue wait included) passes; the operation must release its resources when
 * the signal fires, and its slot is freed only when it has really finished.
 */
export class Limiter {
  private running = 0;
  private readonly queue: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
    private readonly timeoutMs: number,
  ) {}

  get inFlight(): number {
    return this.running;
  }

  get queued(): number {
    return this.queue.length;
  }

  async run<T>(op: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new ToolError('TIMEOUT', 'The operation timed out.', true)),
      this.timeoutMs,
    );
    timer.unref();
    try {
      await this.acquire(controller.signal);
      // The slot is held until `op` really settles, not until the deadline:
      // a timed-out operation keeps its slot until its IMAP socket is closed.
      // Called inside a promise so that a synchronous throw still settles it.
      const pending = Promise.resolve().then(() => op(controller.signal));
      const free = () => this.release();
      pending.then(free, free);
      return await raceAbort(pending, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private acquire(signal: AbortSignal): Promise<void> {
    if (this.running < this.maxConcurrent) {
      this.running++;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(
        new ToolError('BUSY', 'The server is busy; too many requests are waiting. Retry later.', true),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        this.running++;
        resolve();
      };
      const onAbort = () => {
        const i = this.queue.indexOf(grant);
        if (i >= 0) this.queue.splice(i, 1);
        reject(signal.reason);
      };
      this.queue.push(grant);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private release(): void {
    this.running--;
    const next = this.queue.shift();
    if (next) next();
  }
}

/**
 * Resolves with `promise`, or rejects with the abort reason as soon as `signal`
 * aborts. The slot of the limiter is released only when `promise` settles.
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

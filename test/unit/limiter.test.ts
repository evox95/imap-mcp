import { afterEach, describe, expect, it, vi } from 'vitest';
import { Limiter } from '../../src/limiter.js';

/** Lets queued promise callbacks run; the limiter starts operations asynchronously. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => vi.useRealTimers());

describe('Limiter', () => {
  it('runs up to maxConcurrent operations in parallel and queues the next', async () => {
    const limiter = new Limiter(2, 1, 1000);
    const gates = [deferred<number>(), deferred<number>(), deferred<number>()];
    const started: number[] = [];
    const runs = gates.map((gate, index) =>
      limiter.run(async () => {
        started.push(index);
        return gate.promise;
      }),
    );
    await flush();
    expect(started).toEqual([0, 1]);
    expect(limiter.inFlight).toBe(2);
    expect(limiter.queued).toBe(1);
    gates[0]!.resolve(10);
    await expect(runs[0]).resolves.toBe(10);
    await flush();
    expect(started).toEqual([0, 1, 2]);
    gates[1]!.resolve(20);
    gates[2]!.resolve(30);
    await expect(Promise.all(runs)).resolves.toEqual([10, 20, 30]);
    expect(limiter.inFlight).toBe(0);
    expect(limiter.queued).toBe(0);
  });

  it('rejects callers beyond maxQueued with BUSY', async () => {
    const limiter = new Limiter(1, 1, 1000);
    const gate = deferred<void>();
    const first = limiter.run(() => gate.promise);
    const second = limiter.run(() => Promise.resolve());
    const third = limiter.run(() => Promise.resolve());
    await expect(third).rejects.toMatchObject({ code: 'BUSY' });
    gate.resolve();
    await Promise.all([first, second]);
    expect(limiter.inFlight).toBe(0);
    expect(limiter.queued).toBe(0);
  });

  it('rejects on timeout with TIMEOUT and aborts the operation signal', async () => {
    vi.useFakeTimers();
    const limiter = new Limiter(1, 1, 25);
    const gate = deferred<void>();
    let signal: AbortSignal | undefined;
    const run = limiter.run((received) => {
      signal = received;
      return gate.promise;
    });
    const assertion = expect(run).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(25);
    await assertion;
    expect(signal?.aborted).toBe(true);
    expect(limiter.inFlight).toBe(1);
    gate.resolve();
    await flush();
    expect(limiter.inFlight).toBe(0);
  });

  it('holds a timed-out operation slot until its promise settles', async () => {
    vi.useFakeTimers();
    const limiter = new Limiter(1, 1, 10);
    const active = deferred<void>();
    const queued = deferred<void>();
    let queuedStarted = false;
    const first = limiter.run(() => active.promise);
    const firstAssertion = expect(first).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(1);
    const second = limiter.run(() => {
      queuedStarted = true;
      return queued.promise;
    });
    await vi.advanceTimersByTimeAsync(9);
    await firstAssertion;
    expect(queuedStarted).toBe(false);
    expect(limiter.inFlight).toBe(1);
    expect(limiter.queued).toBe(1);
    active.resolve();
    await flush();
    expect(queuedStarted).toBe(true);
    queued.resolve();
    await second;
    expect(limiter.inFlight).toBe(0);
    expect(limiter.queued).toBe(0);
  });

  it('removes a queued operation when its wait times out', async () => {
    vi.useFakeTimers();
    const limiter = new Limiter(1, 1, 10);
    const active = deferred<void>();
    const first = limiter.run(() => active.promise);
    const firstAssertion = expect(first).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(1);
    const second = limiter.run(() => Promise.resolve());
    const secondAssertion = expect(second).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(10);
    await Promise.all([firstAssertion, secondAssertion]);
    expect(limiter.queued).toBe(0);
    expect(limiter.inFlight).toBe(1);
    active.resolve();
    await flush();
    expect(limiter.inFlight).toBe(0);
  });

  it('releases the slot when the operation throws synchronously', async () => {
    const limiter = new Limiter(1, 0, 1000);
    await expect(
      limiter.run(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    await flush();
    expect(limiter.inFlight).toBe(0);
    await expect(limiter.run(async () => 'ok')).resolves.toBe('ok');
  });
});

/** Rate limiting and concurrency control. */

/** Sliding-window counter per key, e.g. "5 per minute and 200 per day per user". */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly windows: { limit: number; ms: number }[],
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Record a hit for `key` if it is under every limit.
   * Returns 0 when allowed, otherwise how many ms until the next hit would be allowed.
   * A limit of 0 means "no limit" for that window.
   */
  take(key: string): number {
    const t = this.now();
    const maxMs = Math.max(0, ...this.windows.map((w) => w.ms));
    const list = (this.hits.get(key) ?? []).filter((h) => t - h < maxMs);
    let wait = 0;
    for (const w of this.windows) {
      if (w.limit <= 0) continue;
      const inWindow = list.filter((h) => t - h < w.ms);
      if (inWindow.length >= w.limit) {
        const oldest = inWindow[inWindow.length - w.limit]!;
        wait = Math.max(wait, oldest + w.ms - t);
      }
    }
    if (wait > 0) {
      this.hits.set(key, list);
      return wait;
    }
    list.push(t);
    this.hits.set(key, list);
    return 0;
  }

  /** Drop keys with no recent hits (call now and then to bound memory). */
  prune(): void {
    const t = this.now();
    const maxMs = Math.max(0, ...this.windows.map((w) => w.ms));
    for (const [k, list] of this.hits) {
      const kept = list.filter((h) => t - h < maxMs);
      if (kept.length) this.hits.set(k, kept);
      else this.hits.delete(k);
    }
  }
}

export class QueueFullError extends Error {
  override name = "QueueFullError";
}

/** Allows `max` tasks at once; up to `maxQueue` more wait in FIFO order. */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly max: number,
    private readonly maxQueue: number,
  ) {}

  get running(): number {
    return this.active;
  }
  get queued(): number {
    return this.waiting.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      if (this.waiting.length >= this.maxQueue) throw new QueueFullError("Too many requests are waiting.");
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      // Hand the slot straight to the next waiter; otherwise free it.
      if (next) next();
      else this.active--;
    }
  }
}

/** Runs tasks with the same key one after another (e.g. one Claude session at a time). */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.catch(() => undefined).then(task);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

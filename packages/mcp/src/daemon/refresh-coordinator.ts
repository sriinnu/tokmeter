/** Serialize refreshes and share exactly one queued full scan after an incremental refresh. */
export class RefreshCoordinator<T> {
  private flight: { full: boolean; promise: Promise<T> } | null = null;
  private queuedFull: Promise<T> | null = null;

  private samples: { durationMs: number; waitMs: number; full: boolean; failed: boolean }[] = [];
  diagnostics() {
    const summarize = (values: number[]) => {
      values.sort((a, b) => a - b);
      return {
        p50: values[Math.ceil(values.length * 0.5) - 1] ?? null,
        p95: values[Math.ceil(values.length * 0.95) - 1] ?? null,
      };
    };
    return {
      busy: this.busy,
      queuedFull: !!this.queuedFull,
      samples: this.samples.length,
      failed: this.samples.filter((s) => s.failed).length,
      durationMs: summarize(this.samples.map((s) => s.durationMs)),
      queueWaitMs: summarize(this.samples.map((s) => s.waitMs)),
      last: this.samples.at(-1) ?? null,
    };
  }

  constructor(private readonly refresh: (full: boolean) => Promise<T>) {}

  get busy(): boolean {
    return this.flight !== null || this.queuedFull !== null;
  }

  run(full: boolean): Promise<T> {
    // An ordinary read can use the refresh already in flight, even when a
    // forced scan is queued behind it. Forced callers still share that queue.
    if (!full && this.flight) return this.flight.promise;
    if (this.queuedFull) return this.queuedFull;
    if (this.flight) {
      if (!full || this.flight.full) return this.flight.promise;
      const requested = performance.now();
      const queued = this.flight.promise
        .catch(() => undefined)
        .then(() => this.start(true, requested));
      const result = queued.finally(() => {
        if (this.queuedFull === result) this.queuedFull = null;
      });
      this.queuedFull = result;
      return result;
    }
    return this.start(full);
  }

  /**
   * Stale-while-revalidate: hand back `current` at once and, when it is at
   * least `ttlMs` old and nothing is in flight, start an incremental refresh
   * in the background. For hot-path readers that must answer now and can show
   * the age of what they got.
   */
  serveStale(current: T, ageMs: number, ttlMs: number, onError: (error: unknown) => void): T {
    if (!this.busy && ageMs >= ttlMs) void this.run(false).catch(onError);
    return current;
  }

  private start(full: boolean, requested = performance.now()): Promise<T> {
    const started = performance.now();
    let failed = false;
    const promise = Promise.resolve()
      .then(() => this.refresh(full))
      .catch((error) => {
        failed = true;
        throw error;
      })
      .finally(() => {
        this.samples.push({
          full,
          failed,
          waitMs: Math.round(started - requested),
          durationMs: Math.round(performance.now() - started),
        });
        if (this.samples.length > 128) this.samples.shift();
        if (this.flight?.promise === promise) this.flight = null;
      });
    this.flight = { full, promise };
    return promise;
  }
}

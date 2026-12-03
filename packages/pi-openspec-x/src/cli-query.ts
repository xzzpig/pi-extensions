import { CliProcessTerminatedError } from "./cli-process.ts";

const MAX_IN_FLIGHT = 32;
const MAX_CACHED = 32;
const MAX_CACHED_BYTES = 8 * 1024 * 1024;

/** An invalidation aborts owned queries and releases all cached replies at once. */
export class OpenspecQueryScope {
  private controller = new AbortController();
  private pending = new Map<string, Promise<string>>();
  private cache = new Map<
    string,
    { reply: string; bytes: number; expires: number }
  >();
  private cachedBytes = 0;
  private running = 0;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  invalidate(): void {
    const old = this.controller;
    this.controller = new AbortController();
    this.pending.clear();
    this.cache.clear();
    this.cachedBytes = 0;
    old.abort();
  }

  private deleteCached(key: string) {
    this.cachedBytes -= this.cache.get(key)?.bytes ?? 0;
    this.cache.delete(key);
  }

  private remember(key: string, reply: string, ttlMs: number) {
    const bytes = Buffer.byteLength(reply);
    if (bytes > MAX_CACHED_BYTES) return;
    this.deleteCached(key);
    while (
      this.cache.size >= MAX_CACHED ||
      this.cachedBytes + bytes > MAX_CACHED_BYTES
    ) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.deleteCached(oldest);
    }
    this.cache.set(key, { reply, bytes, expires: performance.now() + ttlMs });
    this.cachedBytes += bytes;
  }

  async query(
    key: string,
    caller: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<string>,
    ttlMs = 0,
  ): Promise<string> {
    const ownSignal = this.signal;
    const signal =
      caller && caller !== ownSignal
        ? AbortSignal.any([caller, ownSignal])
        : ownSignal;
    const assertCurrent = () => {
      if (signal.aborted)
        throw new CliProcessTerminatedError(
          "aborted",
          "OpenSpec query was cancelled.",
        );
    };
    assertCurrent();
    const cached = this.cache.get(key);
    if (cached && cached.expires > performance.now()) return cached.reply;
    if (cached) this.deleteCached(key);
    const pending = this.pending.get(key);
    if (pending) return pending;
    if (this.running >= MAX_IN_FLIGHT)
      throw new Error("Too many concurrent OpenSpec queries in this context.");

    const started = Promise.resolve().then(async () => {
      assertCurrent();
      const reply = await run(signal);
      assertCurrent();
      if (ttlMs > 0) this.remember(key, reply, ttlMs);
      return reply;
    });
    this.running++;
    this.pending.set(key, started);
    try {
      return await started;
    } finally {
      this.running--;
      if (this.pending.get(key) === started) this.pending.delete(key);
    }
  }
}

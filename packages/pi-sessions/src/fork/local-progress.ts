import type { CatalogProgress, CatalogRecord } from "./session-catalog.ts";

type Tree = "live" | "archive";

export interface InteractiveLocalProgressOptions {
  onProgress: (records: CatalogRecord[], progress: CatalogProgress) => unknown;
  snapshot: () => CatalogRecord[];
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * Interactive local progress aggregation. The first non-empty batch of each
 * phase is published immediately; later local batches are combined before
 * calling `infos()`, with publication after four batches or 50 ms since the
 * last publication. Serial publication and disposal keep a cancelled or
 * failed load from publishing a late snapshot.
 */
export class InteractiveLocalProgress {
  private readonly onProgress: InteractiveLocalProgressOptions["onProgress"];
  private readonly snapshot: InteractiveLocalProgressOptions["snapshot"];
  private readonly signal: AbortSignal | undefined;
  private readonly now: () => number;
  private readonly publishedNonEmpty = new Set<Tree>();
  private queue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingBatches = 0;
  private pendingPhase: Tree = "live";
  private pendingProgress: CatalogProgress | undefined;
  private lastPublishAt: number;
  private disposed = false;
  private ending = false;
  private failure: unknown;
  private hasFailure = false;
  private readonly abortListener: (() => void) | undefined;

  constructor(options: InteractiveLocalProgressOptions) {
    this.onProgress = options.onProgress;
    this.snapshot = options.snapshot;
    this.signal = options.signal;
    this.now = options.now ?? (() => Date.now());
    this.lastPublishAt = this.now();
    if (this.signal) {
      this.abortListener = () => this.dispose();
      if (this.signal.aborted) this.dispose();
      else this.signal.addEventListener("abort", this.abortListener, { once: true });
    }
  }

  /** Record one fully committed local batch. */
  recordBatch(
    phase: Tree,
    progress: CatalogProgress,
    nonEmpty: boolean,
  ): Promise<void> {
    if (this.hasFailure) return Promise.reject(this.failure);
    if (this.disposed || this.ending || this.signal?.aborted) return Promise.resolve();
    this.pendingPhase = phase;
    this.pendingProgress = progress;

    if (nonEmpty && !this.publishedNonEmpty.has(phase)) {
      this.publishedNonEmpty.add(phase);
      return this.publishCaptured(progress);
    }

    this.pendingBatches++;
    if (this.pendingBatches >= 4) {
      return this.publishCaptured(progress);
    }
    this.ensureTimer();
    return this.awaitQueue();
  }

  /** Publish pending batches before a phase switch. */
  async flush(): Promise<void> {
    if (this.hasFailure) throw this.failure;
    if (this.disposed || this.ending || this.signal?.aborted) return;
    if (this.pendingBatches > 0) {
      const progress =
        this.pendingProgress ?? { loaded: 0, total: 0, phase: this.pendingPhase };
      await this.publishCaptured(progress);
      return;
    }
    await this.queue;
    if (this.hasFailure) throw this.failure;
  }

  /**
   * Stop publishing at the end of a load without dispatching a duplicate
   * final progress; wait for any already-running publication to settle.
   */
  async drain(): Promise<void> {
    this.ending = true;
    this.clearTimer();
    this.pendingBatches = 0;
    this.pendingProgress = undefined;
    await this.queue;
    this.dispose();
    if (this.hasFailure) throw this.failure;
    this.signal?.throwIfAborted();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.pendingBatches = 0;
    this.pendingProgress = undefined;
    if (this.signal && this.abortListener)
      this.signal.removeEventListener("abort", this.abortListener);
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private ensureTimer(): void {
    if (this.timer !== undefined || this.disposed || this.ending) return;
    const delay = Math.max(0, this.lastPublishAt + 50 - this.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (
        this.disposed ||
        this.ending ||
        this.signal?.aborted ||
        this.pendingBatches === 0
      )
        return;
      const progress =
        this.pendingProgress ?? { loaded: 0, total: 0, phase: this.pendingPhase };
      void this.publishCaptured(progress).catch(() => {});
    }, delay);
  }

  private publishCaptured(progress: CatalogProgress): Promise<void> {
    this.clearTimer();
    this.pendingBatches = 0;
    this.pendingProgress = undefined;
    this.lastPublishAt = this.now();
    let records: CatalogRecord[];
    try {
      records = this.snapshot();
    } catch (error) {
      this.hasFailure = true;
      this.failure = error;
      this.dispose();
      return Promise.reject(error);
    }
    const task = this.queue.then(async () => {
      if (
        this.disposed ||
        this.ending ||
        this.signal?.aborted ||
        this.hasFailure
      )
        return;
      await this.onProgress(records, progress);
    });
    this.queue = task.catch((error) => {
      if (!this.hasFailure) {
        this.hasFailure = true;
        this.failure = error;
      }
      this.dispose();
    });
    return task;
  }

  private awaitQueue(): Promise<void> {
    return this.queue.then(() => {
      if (this.hasFailure) throw this.failure;
    });
  }
}

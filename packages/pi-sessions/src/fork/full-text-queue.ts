import { usableObservation } from "./storage/file-snapshot.ts";
import { archiveCacheKey } from "./storage/backend.ts";
import { resolve } from "node:path";
import type { SessionRecord } from "../types.ts";
import { noteRead } from "./io-probe.ts";
import { remoteFingerprint } from "./full-text.ts";

export const FULL_TEXT_QUEUE_CONCURRENCY = 10;

export interface FullTextQueueContext {
  round: number;
  lifecycle: number;
  signal?: AbortSignal;
  omitted: boolean;
  epoch?: number;
}

export interface FullTextQueueHost {
  verifyCached(
    record: SessionRecord,
    context?: FullTextQueueContext,
  ): boolean | Promise<boolean>;
  scan(
    record: SessionRecord,
    context: FullTextQueueContext,
  ): Promise<string | undefined>;
  markVerified(
    record: SessionRecord,
    round: number,
    text: string | undefined,
    context: FullTextQueueContext,
  ): boolean;
  isCurrent(record: SessionRecord, context: FullTextQueueContext): boolean;
  onVerified(record: SessionRecord, context: FullTextQueueContext): void;
  onFailed?(record: SessionRecord, context: FullTextQueueContext): void;
  onError(
    record: SessionRecord,
    error: unknown,
    context: FullTextQueueContext,
  ): void;
  discardBody?(record: SessionRecord): void;
}

export interface FullTextQueueOptions {
  maxConcurrency?: number;
  yieldTask?: () => Promise<void>;
}

export interface FullTextQueueScopeOptions {
  complete: boolean;
  signal?: AbortSignal;
}

interface QueueMember {
  key: string;
  record: SessionRecord;
  present: boolean;
  attempted: boolean;
  pendingRound?: number;
  activeTask?: QueueTask;
}

interface QueueTask {
  round: number;
  lifecycle: number;
  promise: Promise<void>;
}

interface QueueEntry {
  key: string;
  round: number;
}

function sameLocalIdentity(
  a: NonNullable<SessionRecord["physicalIdentity"]> | undefined,
  b: NonNullable<SessionRecord["physicalIdentity"]> | undefined,
): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.realPath === b.realPath &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs)
  );
}

/** Stable per-scope item identity used for queue diffing and deduplication. */
export class FullTextQueueIdentity {
  private readonly remoteIds = new WeakMap<object, number>();
  private nextRemoteId = 1;

  key(record: SessionRecord): string {
    if (record.archiveRef && !record.observation)
      return archiveCacheKey(record.archiveRef);
    if (record.observation !== undefined) {
      let id = this.remoteIds.get(record.observation);
      if (id === undefined) {
        id = this.nextRemoteId++;
        this.remoteIds.set(record.observation, id);
      }
      return `remote\0${remoteBaseKey(record)}\0${id}`;
    }
    const published = record.physicalIdentity;
    return `local\0${resolve(record.info.path)}\0${published?.realPath ?? ""}\0${published?.dev ?? ""}\0${published?.ino ?? ""}\0${published?.size ?? ""}\0${published?.mtimeMs ?? ""}`;
  }

  sameRecord(a: SessionRecord, b: SessionRecord): boolean {
    return this.key(a) === this.key(b);
  }

  sameLocal(a: SessionRecord, b: SessionRecord): boolean {
    return (
      !a.archiveRef &&
      !b.archiveRef &&
      a.observation === undefined &&
      b.observation === undefined &&
      resolve(a.info.path) === resolve(b.info.path) &&
      sameLocalIdentity(a.physicalIdentity, b.physicalIdentity)
    );
  }
}

/**
 * Cursor-based bounded Full verification queue.
 *
 * Scope updates enqueue only new/changed identities; dequeue advances a head
 * cursor and skips stale, absent, attempted or superseded entries. Tasks share
 * one concurrency budget and yield to the event loop before each shard.
 */
export class FullTextQueue {
  private readonly host: FullTextQueueHost;
  private readonly identity = new FullTextQueueIdentity();
  private readonly maxConcurrency: number;
  private readonly yieldTask: () => Promise<void>;
  private readonly members = new Map<string, QueueMember>();
  private readonly activeByKey = new Map<string, QueueTask>();
  private readonly runningByLifecycle = new Map<number, number>();
  private pending: QueueEntry[] = [];
  private head = 0;
  private scheduled = false;
  private active = false;
  private stopped = true;
  private currentRound = 0;
  private lifecycleValue = 0;
  private signal: AbortSignal | undefined;

  constructor(host: FullTextQueueHost, options: FullTextQueueOptions = {}) {
    this.host = host;
    this.maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? FULL_TEXT_QUEUE_CONCURRENCY),
    );
    this.yieldTask =
      options.yieldTask ??
      (() => new Promise<void>((resolveYield) => setImmediate(resolveYield)));
  }

  get lifecycle(): number {
    return this.lifecycleValue;
  }

  get round(): number {
    return this.currentRound;
  }

  get isActive(): boolean {
    return this.active && !this.stopped;
  }

  get pendingCount(): number {
    return Math.max(0, this.pending.length - this.head);
  }

  /** Activate a fresh Full lifecycle with its first verification round. */
  start(
    round: number,
    records: readonly SessionRecord[],
    options: FullTextQueueScopeOptions,
  ): void {
    this.lifecycleValue++;
    this.stopped = false;
    this.active = true;
    this.currentRound = round;
    this.signal = options.signal;
    this.pending = [];
    this.head = 0;
    this.members.clear();
    this.activeByKey.clear();
    this.scheduled = false;
    this.setRecords(records, options);
  }

  /** Stop the current lifecycle; late tasks cannot publish or touch new state. */
  stop(): void {
    this.stopped = true;
    this.active = false;
    this.lifecycleValue++;
    this.pending = [];
    this.head = 0;
    this.members.clear();
    this.activeByKey.clear();
    this.scheduled = false;
  }

  /** Begin a new verification round in the same Full lifecycle. */
  beginRound(
    round: number,
    records: readonly SessionRecord[],
    options: FullTextQueueScopeOptions,
  ): void {
    if (!this.active || this.stopped) {
      this.start(round, records, options);
      return;
    }
    this.currentRound = round;
    this.signal = options.signal ?? this.signal;
    this.pending = [];
    this.head = 0;
    for (const member of this.members.values()) {
      member.attempted = false;
      member.pendingRound = undefined;
    }
    this.setRecords(records, options);
  }

  /** Diff the published scope and enqueue only new or newly-present items. */
  setRecords(
    records: readonly SessionRecord[],
    options: FullTextQueueScopeOptions,
  ): void {
    if (!this.active || this.stopped) return;
    if (options.signal !== undefined) this.signal = options.signal;
    const incoming = new Map<string, SessionRecord>();
    const incomingRemoteBases = new Map<string, string>();
    for (const record of records) {
      const key = this.identity.key(record);
      if (!incoming.has(key)) incoming.set(key, record);
      const base = remoteBaseKey(record);
      if (base !== undefined && !incomingRemoteBases.has(base))
        incomingRemoteBases.set(base, key);
    }
    for (const [key, record] of incoming) {
      let member = this.members.get(key);
      if (!member) {
        member = {
          key,
          record,
          present: true,
          attempted: false,
        };
        this.members.set(key, member);
      } else {
        member.record = record;
        member.present = true;
      }
      this.enqueue(member);
    }
    for (const [key, member] of [...this.members]) {
      if (incoming.has(key)) continue;
      if (options.complete) {
        this.members.delete(key);
        member.present = false;
        member.pendingRound = undefined;
        this.host.discardBody?.(member.record);
      } else {
        const base = remoteBaseKey(member.record);
        if (
          base !== undefined &&
          incomingRemoteBases.has(base) &&
          incomingRemoteBases.get(base) !== key
        ) {
          // A newer same-fingerprint remote reference superseded this member.
          this.members.delete(key);
          member.present = false;
          member.pendingRound = undefined;
        } else {
          // Progressive live-only progress can temporarily omit remote rows.
          // Keep the member and its cache; re-enqueue when it is replayed.
          member.present = false;
        }
      }
    }
    this.compact();
    this.schedule();
  }

  private enqueue(member: QueueMember): void {
    if (!this.active || this.stopped || !member.present) return;
    if (member.attempted) return;
    if (member.pendingRound === this.currentRound) return;
    if (member.activeTask?.round === this.currentRound) return;
    const remote = member.record.observation;
    if (
      remote &&
      (!usableObservation(remote) || member.record.actionable === false)
    ) {
      member.attempted = true;
      return;
    }
    member.pendingRound = this.currentRound;
    this.pending.push({ key: member.key, round: this.currentRound });
  }

  private nextEntry(): QueueEntry | undefined {
    while (this.head < this.pending.length) {
      const entry = this.pending[this.head++]!;
      const member = this.members.get(entry.key);
      if (!member) continue;
      if (member.pendingRound === entry.round) member.pendingRound = undefined;
      if (entry.round !== this.currentRound) continue;
      if (!member.present || member.attempted) continue;
      if (member.activeTask?.round === entry.round) continue;
      return entry;
    }
    this.compact();
    return undefined;
  }

  private compact(): void {
    if (this.head >= this.pending.length) {
      this.pending = [];
      this.head = 0;
      return;
    }
    if (this.head >= 64 && this.head * 2 >= this.pending.length) {
      this.pending = this.pending.slice(this.head);
      this.head = 0;
    }
  }

  private schedule(): void {
    if (!this.active || this.stopped || this.scheduled) return;
    if (
      (this.runningByLifecycle.get(this.lifecycleValue) ?? 0) >=
      this.maxConcurrency
    )
      return;
    if (this.head >= this.pending.length) return;
    this.scheduled = true;
    void this.yieldTask().then(() => {
      this.scheduled = false;
      if (!this.active || this.stopped) return;
      this.fill();
    });
  }

  private fill(): void {
    // Cached hits complete synchronously, so bound this slice by the slots
    // available when it starts; remaining entries wait for the next yield.
    const available =
      this.maxConcurrency -
      (this.runningByLifecycle.get(this.lifecycleValue) ?? 0);
    let started = 0;
    while (started < available) {
      const running = this.runningByLifecycle.get(this.lifecycleValue) ?? 0;
      if (running >= this.maxConcurrency) break;
      const entry = this.nextEntry();
      if (!entry) break;
      const member = this.members.get(entry.key);
      if (!member) continue;
      const lifecycle = this.lifecycleValue;
      this.runningByLifecycle.set(lifecycle, running + 1);
      this.startTask(entry, member, lifecycle);
      started++;
    }
    this.compact();
  }

  private startTask(
    entry: QueueEntry,
    member: QueueMember,
    lifecycle: number,
  ): void {
    const previous = this.activeByKey.get(entry.key);
    const task: QueueTask = {
      round: entry.round,
      lifecycle,
      promise: Promise.resolve(),
    };
    this.activeByKey.set(entry.key, task);
    member.activeTask = task;
    const context: FullTextQueueContext = {
      round: entry.round,
      lifecycle,
      signal: this.signal,
      omitted: false,
    };
    task.promise = (async () => {
      try {
        if (previous && previous !== task)
          await previous.promise.catch(() => {});
        if (!this.isLive(entry, member, task, context)) return;
        noteRead({ kind: "fullTextQueueItem", path: member.record.info.path });
        const verification = this.host.verifyCached(member.record, context);
        const cached =
          typeof (verification as { then?: unknown } | null)?.then ===
          "function"
            ? await (verification as Promise<boolean>)
            : (verification as boolean);
        if (!this.isLive(entry, member, task, context)) return;
        if (cached) {
          const marked = this.host.markVerified(
            member.record,
            entry.round,
            undefined,
            context,
          );
          if (entry.round === this.currentRound) member.attempted = true;
          if (marked) {
            if (this.isLive(entry, member, task, context))
              this.host.onVerified(member.record, context);
          } else if (entry.round === this.currentRound) {
            this.host.onFailed?.(member.record, context);
          }
          return;
        }
        const result = await this.host.scan(member.record, context);
        if (context.omitted) {
          if (
            this.members.get(entry.key) === member &&
            entry.round === this.currentRound
          )
            member.attempted = false;
          return;
        }
        if (!this.isLive(entry, member, task, context)) {
          if (this.members.get(entry.key) !== member)
            this.host.discardBody?.(member.record);
          else if (!member.present && entry.round === this.currentRound)
            member.attempted = false;
          return;
        }
        if (result !== undefined) {
          const marked = this.host.markVerified(
            member.record,
            entry.round,
            result,
            context,
          );
          if (entry.round === this.currentRound) member.attempted = true;
          if (marked) {
            if (this.isLive(entry, member, task, context))
              this.host.onVerified(member.record, context);
          } else if (entry.round === this.currentRound) {
            this.host.onFailed?.(member.record, context);
          }
        } else {
          if (entry.round === this.currentRound) {
            member.attempted = true;
            this.host.onFailed?.(member.record, context);
          }
        }
      } catch (error) {
        if (task.lifecycle !== this.lifecycleValue || this.stopped) return;
        if (
          this.members.get(entry.key) !== member ||
          member.activeTask !== task ||
          entry.round !== this.currentRound
        )
          return;
        member.attempted = true;
        this.host.onError(member.record, error, context);
        this.host.onFailed?.(member.record, context);
      } finally {
        const running = this.runningByLifecycle.get(task.lifecycle) ?? 0;
        if (running <= 1) this.runningByLifecycle.delete(task.lifecycle);
        else this.runningByLifecycle.set(task.lifecycle, running - 1);
        if (member.activeTask === task) member.activeTask = undefined;
        if (this.activeByKey.get(entry.key) === task)
          this.activeByKey.delete(entry.key);
        if (task.lifecycle === this.lifecycleValue) this.schedule();
      }
    })();
  }

  private isLive(
    entry: QueueEntry,
    member: QueueMember,
    task: QueueTask,
    context: FullTextQueueContext,
  ): boolean {
    return (
      this.active &&
      !this.stopped &&
      task.lifecycle === this.lifecycleValue &&
      entry.round === this.currentRound &&
      this.members.get(entry.key) === member &&
      member.present &&
      member.activeTask === task &&
      this.host.isCurrent(member.record, context)
    );
  }
}

function remoteBaseKey(record: SessionRecord): string | undefined {
  if (record.observation === undefined) return undefined;
  const fingerprint = remoteFingerprint(record);
  if (fingerprint === undefined) return undefined;
  return record.archiveRef
    ? archiveCacheKey(record.archiveRef)
    : `${record.info.path}\0${fingerprint}`;
}

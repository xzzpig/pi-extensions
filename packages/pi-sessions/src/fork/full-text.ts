import { usableObservation } from "./storage/file-snapshot.ts";
import { archiveCacheKey } from "./storage/backend.ts";
import {
  localMutationPath,
  SnapshotReader,
  observationFingerprint as fingerprintForRemote,
  type FullTextStoreOptions,
} from "./storage/file-snapshot.ts";
export type { FullTextStoreOptions } from "./storage/file-snapshot.ts";
import {
  invalidateRemoteBrowseSummary,
  isRemoteSummaryReused,
} from "./storage/browse-summary-cache.ts";
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  read,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { mountedRecordRoot } from "./storage/file-interaction.ts";
import type { SessionRecord } from "../types.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import { noteGuard } from "./guard-probe.ts";
import { noteRead } from "./io-probe.ts";
import { createTextDecoder, JsonlLineSplitter } from "./jsonl-lines.ts";
import { openVerified } from "./safe-read.ts";
import {
  assertDistinctSessionRoots,
  SessionRootsOverlapError,
} from "./session-catalog.ts";
import type { MutationResult } from "./mutation-log.ts";

interface LocalTextEntry {
  size: number;
  mtimeMs: number;
  realPath: string;
  dev: number;
  ino: number;
  text: string;
  remoteFingerprint?: never;
  remoteRef?: never;
}
type TextEntry =
  | LocalTextEntry
  | {
      text: string;
      remoteFingerprint: string;
      remoteRef: NonNullable<SessionRecord["observation"]>;
      affected(paths: readonly string[], directories: boolean): boolean;
    };
interface PassEntry {
  round: number;
  text: string;
  realPath?: string;
  dev?: number;
  ino?: number;
  size?: number;
  mtimeMs?: number;
  remoteFingerprint?: string;
  remoteRef?: NonNullable<SessionRecord["observation"]>;
}
export interface FullTextScanOptions {
  acceptRemote?: () => boolean;
  signal?: AbortSignal;
  requestId?: string;
  readBlock?: (read: () => Promise<number>) => Promise<number>;
  /** Queue round for a Picker verification; stale scans cannot overwrite newer bodies. */
  round?: number;
}
interface RemoteOperation {
  readonly key: string;
  readonly remoteRef: NonNullable<SessionRecord["observation"]>;
}
export class FullTextCapabilityError extends Error {}
let nextScan = 0;

function recordKey(record: SessionRecord): string {
  if (record.archiveRef) return archiveCacheKey(record.archiveRef);
  if (record.observation === undefined) return resolve(record.info.path);
  return `${record.info.path}\0${remoteFingerprint(record) ?? ""}`;
}

export function remoteFingerprint(record: SessionRecord): string | undefined {
  const remote = record.observation;
  if (!usableObservation(remote) || record.actionable === false)
    return undefined;
  return fingerprintForRemote(remote);
}

export function canFullText(): boolean {
  if (
    !hostCapabilities().jsonl ||
    typeof constants.O_NONBLOCK !== "number" ||
    typeof constants.O_NOFOLLOW !== "number"
  )
    return false;
  let fd: number | undefined;
  try {
    fd = openSync(
      "/dev/null",
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    realpathSync(`/proc/self/fd/${fd}`);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sameIdentity(
  a: Pick<LocalTextEntry, "realPath" | "dev" | "ino" | "size" | "mtimeMs">,
  b: Pick<LocalTextEntry, "realPath" | "dev" | "ino" | "size" | "mtimeMs">,
): boolean {
  return (
    a.realPath === b.realPath &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}
function identity(
  record: SessionRecord,
): Omit<LocalTextEntry, "text"> | undefined {
  try {
    const path = resolve(record.info.path),
      realPath = realpathSync(path),
      stat = statSync(path),
      root = realpathSync(mountedRecordRoot(record)),
      part = relative(root, realPath),
      published = record.physicalIdentity;
    if (
      !stat.isFile() ||
      isAbsolute(part) ||
      part === ".." ||
      part.startsWith(`..${sep}`) ||
      !published ||
      published.realPath !== realPath ||
      published.dev !== stat.dev ||
      published.ino !== stat.ino ||
      published.size !== stat.size ||
      published.mtimeMs !== stat.mtimeMs
    )
      return undefined;
    return {
      realPath,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return undefined;
  }
}
function descriptorInside(
  fd: number,
  record: SessionRecord,
  expected: Omit<LocalTextEntry, "text">,
): boolean {
  try {
    const stat = fstatSync(fd),
      path = realpathSync(`/proc/self/fd/${fd}`),
      root = realpathSync(mountedRecordRoot(record)),
      part = relative(root, path);
    return (
      stat.isFile() &&
      path === expected.realPath &&
      stat.dev === expected.dev &&
      stat.ino === expected.ino &&
      stat.size === expected.size &&
      stat.mtimeMs === expected.mtimeMs &&
      !isAbsolute(part) &&
      part !== ".." &&
      !part.startsWith(`..${sep}`) &&
      sameIdentity(identity(record)!, expected)
    );
  } catch {
    return false;
  }
}
function messageText(line: string): string | undefined {
  let entry: any;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (entry?.type !== "message") return undefined;
  const message = entry.message;
  if (
    !message ||
    typeof message.role !== "string" ||
    !("content" in message) ||
    !(message.role === "user" || message.role === "assistant")
  )
    return undefined;
  const content = message.content;
  const text =
    typeof content === "string"
      ? content
      : content
          .filter((block: any) => block.type === "text")
          .map((block: any) => block.text)
          .join(" ");
  return text || undefined;
}

/** Per-picker cache; source records never retain bodies after the caller releases projections. */
export class FullTextStore {
  private readonly archiveBodies = new Map<
    string,
    {
      text: string;
      affected?: ReturnType<
        NonNullable<
          import("./storage/backend.ts").SessionArchiveBackend["bodyDependency"]
        >
      >;
    }
  >();
  private readonly pendingArchive = new Map<string, symbol>();
  private readonly bodies = new Map<string, TextEntry>();
  private readonly passes = new Map<string, PassEntry>();
  private projectedRecords = new WeakMap<
    SessionRecord,
    { text: string; record: SessionRecord }
  >();
  private projectedVerified = new WeakMap<SessionRecord, boolean>();
  private readonly snapshots: SnapshotReader;
  private readonly overrideReader?: SnapshotReader;
  private epochValue = 0;
  private roundValue = 0;
  private readonly remoteOperations = new Map<string, RemoteOperation>();

  constructor(options: FullTextStoreOptions = {}) {
    this.snapshots = new SnapshotReader(options);
    if (options.remoteClient) this.overrideReader = this.snapshots;
  }

  get epoch(): number {
    return this.epochValue;
  }
  get size(): number {
    return this.bodies.size + this.archiveBodies.size;
  }
  get verificationRound(): number {
    return this.roundValue;
  }
  clear(): void {
    this.epochValue++;
    this.remoteOperations.clear();
    this.pendingArchive.clear();
    this.archiveBodies.clear();
    this.bodies.clear();
    this.passes.clear();
    this.projectedRecords = new WeakMap();
    this.projectedVerified = new WeakMap();
  }
  /** Start a Picker verification round; cached bodies remain pending input. */
  beginVerificationRound(): number {
    this.roundValue++;
    this.passes.clear();
    return this.roundValue;
  }
  private deleteCached(key: string): void {
    this.pendingArchive.delete(key);
    this.archiveBodies.delete(key);
    this.bodies.delete(key);
    this.passes.delete(key);
  }
  has(record: SessionRecord, context?: "project"): boolean {
    const key = recordKey(record),
      entry = this.bodies.get(key);
    if (record.archiveBackend && !record.observation) {
      if (
        record.actionable === false ||
        !record.archiveRef ||
        !this.archiveBodies.has(key)
      )
        return false;
      if (
        record.archiveBackend.verifyCachedRevision &&
        !record.archiveBackend.verifyCachedRevision(record.archiveRef)
      ) {
        this.deleteCached(key);
        return false;
      }
      return true;
    }
    if (!entry) return false;
    if (record.observation !== undefined) {
      noteRead({
        kind: "fullTextVerifyTask",
        path: record.info.path,
        source: "has",
      });
      const fingerprint = remoteFingerprint(record);
      if (
        fingerprint === undefined ||
        entry.remoteFingerprint !== fingerprint
      ) {
        this.deleteCached(key);
        return false;
      }
      return true;
    }
    if (entry.remoteFingerprint !== undefined) {
      this.deleteCached(key);
      return false;
    }
    const current = identity(record);
    if (!current || !sameIdentity(entry, current)) {
      this.deleteCached(key);
      return false;
    }
    noteRead({
      kind: "fullTextVerifyTask",
      path: record.info.path,
      source: "has",
    });
    let fd: number | undefined;
    try {
      if (!record.archiveTarget || record.archiveTarget.descriptor.capabilities.nativeMove) assertDistinctSessionRoots();
      if (context === "project")
        noteRead({ kind: "fullTextProjectOpen", path: record.info.path });
      fd = openVerified(record.info.path, constants.O_RDONLY, {
        path: resolve(record.info.path),
        ...current,
      });
      if (descriptorInside(fd, record, current)) return true;
    } catch {
      /* Treat a changed or unverifiable descriptor as a miss. */
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    this.deleteCached(key);
    return false;
  }
  /** Verify a cached body for a Picker queue task without project-side probes. */
  verifyCached(record: SessionRecord): boolean {
    if (record.archiveBackend && !record.observation) return this.has(record);
    const key = recordKey(record);
    const entry = this.bodies.get(key);
    if (!entry) {
      this.passes.delete(key);
      return false;
    }
    if (record.observation !== undefined) {
      noteRead({
        kind: "fullTextVerifyTask",
        path: record.info.path,
        source: "queue",
      });
      const fingerprint = remoteFingerprint(record);
      if (
        fingerprint === undefined ||
        entry.remoteFingerprint !== fingerprint ||
        entry.remoteRef !== record.observation
      ) {
        this.deleteCached(key);
        return false;
      }
      return true;
    }
    if (entry.remoteFingerprint !== undefined) {
      this.deleteCached(key);
      return false;
    }
    const current = identity(record);
    if (!current || !sameIdentity(entry, current)) {
      this.deleteCached(key);
      return false;
    }
    noteRead({
      kind: "fullTextVerifyTask",
      path: record.info.path,
      source: "queue",
    });
    let fd: number | undefined;
    try {
      if (!record.archiveTarget || record.archiveTarget.descriptor.capabilities.nativeMove) assertDistinctSessionRoots();
      fd = openVerified(record.info.path, constants.O_RDONLY, {
        path: resolve(record.info.path),
        ...current,
      });
      if (descriptorInside(fd, record, current)) return true;
    } catch {
      /* Treat a changed or unverifiable descriptor as a miss. */
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    this.deleteCached(key);
    return false;
  }
  private beginRemoteOperation(
    key: string,
    remoteRef: NonNullable<SessionRecord["observation"]>,
  ): RemoteOperation {
    const token: RemoteOperation = { key, remoteRef };
    this.remoteOperations.set(key, token);
    return token;
  }
  private ownsRemoteOperation(key: string, token: RemoteOperation): boolean {
    return this.remoteOperations.get(key) === token;
  }
  private finishRemoteOperation(key: string, token: RemoteOperation): void {
    if (this.remoteOperations.get(key) === token)
      this.remoteOperations.delete(key);
  }
  /**
   * Verify a cached remote body in a queue task. Reused browse summaries are
   * compared against a fresh summary read before the cached body may be used.
   */
  async verifyCachedRemote(
    record: SessionRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const remote = record.observation;
    if (!remote || !isRemoteSummaryReused(remote))
      return this.verifyCached(record);
    if (!usableObservation(remote) || record.actionable === false) return false;
    const key = recordKey(record);
    const entry = this.bodies.get(key);
    const fingerprint = remoteFingerprint(record);
    if (
      !entry ||
      entry.remoteFingerprint === undefined ||
      entry.remoteFingerprint !== fingerprint ||
      entry.remoteRef !== remote
    )
      return false;
    const operation = this.beginRemoteOperation(key, remote);
    try {
      await (
        this.overrideReader ??
        record.archiveBackend?.snapshotReader ??
        this.snapshots
      ).verify(remote, signal);
      if (
        !this.ownsRemoteOperation(key, operation) ||
        this.bodies.get(key) !== entry ||
        entry.remoteRef !== remote ||
        remoteFingerprint(record) !== fingerprint
      )
        return false;
      return this.verifyCached(record);
    } catch (error) {
      // A cancelled or superseded verification must not revoke a newer
      // verification/scan result that already owns this key.
      if (
        this.ownsRemoteOperation(key, operation) &&
        this.bodies.get(key) === entry &&
        entry.remoteRef === remote
      ) {
        this.deleteCached(key);
        invalidateRemoteBrowseSummary(remote);
      }
      throw error;
    } finally {
      this.finishRemoteOperation(key, operation);
    }
  }
  markVerified(record: SessionRecord, round: number, text?: string): boolean {
    if (round !== this.roundValue) return false;
    const key = recordKey(record);
    if (record.archiveBackend && !record.observation) {
      const body = this.archiveBodies.get(key)?.text;
      if (body === undefined || record.actionable === false) return false;
      this.passes.set(key, { round, text: body });
      return true;
    }
    const entry = this.bodies.get(key);
    if (!entry) return false;
    const bodyText = text ?? entry.text;
    if (record.observation !== undefined) {
      const fingerprint = remoteFingerprint(record);
      if (
        fingerprint === undefined ||
        entry.remoteFingerprint !== fingerprint ||
        entry.remoteRef !== record.observation
      )
        return false;
      this.passes.set(key, {
        round,
        text: bodyText,
        remoteFingerprint: fingerprint,
        remoteRef: record.observation,
      });
      return true;
    }
    if (entry.remoteFingerprint !== undefined) return false;
    const published = record.physicalIdentity;
    if (
      !published ||
      entry.realPath !== published.realPath ||
      entry.dev !== published.dev ||
      entry.ino !== published.ino ||
      entry.size !== published.size ||
      entry.mtimeMs !== published.mtimeMs
    )
      return false;
    this.passes.set(key, {
      round,
      text: bodyText,
      realPath: entry.realPath,
      dev: entry.dev,
      ino: entry.ino,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
    });
    return true;
  }
  private verifiedText(record: SessionRecord): string | undefined {
    const key = recordKey(record);
    const pass = this.passes.get(key);
    if (!pass || pass.round !== this.roundValue) return undefined;
    if (record.archiveBackend && !record.observation)
      return record.actionable !== false && this.archiveBodies.has(key)
        ? pass.text
        : undefined;
    if (record.observation !== undefined) {
      const fingerprint = remoteFingerprint(record);
      if (
        fingerprint === undefined ||
        pass.remoteRef !== record.observation ||
        pass.remoteFingerprint !== fingerprint
      ) {
        this.passes.delete(key);
        return undefined;
      }
      return pass.text;
    }
    if (pass.remoteFingerprint !== undefined) {
      this.passes.delete(key);
      return undefined;
    }
    const published = record.physicalIdentity;
    if (
      !published ||
      pass.realPath !== published.realPath ||
      pass.dev !== published.dev ||
      pass.ino !== published.ino ||
      pass.size !== published.size ||
      pass.mtimeMs !== published.mtimeMs
    ) {
      this.passes.delete(key);
      return undefined;
    }
    return pass.text;
  }
  isVerified(record: SessionRecord): boolean {
    return this.verifiedText(record) !== undefined;
  }
  /** Pure-memory projection for Picker renders; never checks or opens files. */
  projectVerified(
    records: readonly SessionRecord[],
    enabled: boolean,
  ): SessionRecord[] {
    return records.map((record) => {
      const body = enabled ? this.verifiedText(record) : undefined;
      const verified = body !== undefined;
      const text = body ?? record.titleText ?? "";
      const prior = this.projectedRecords.get(record);
      let projected: SessionRecord;
      if (prior && prior.text === text) {
        projected = prior.record;
      } else {
        if (prior) this.projectedVerified.set(prior.record, false);
        projected =
          record.info.allMessagesText === text
            ? record
            : { ...record, info: { ...record.info, allMessagesText: text } };
        this.projectedRecords.set(record, { text, record: projected });
      }
      this.projectedVerified.set(projected, verified);
      return projected;
    });
  }
  /** Whether `record` is the currently published projection of a verified body. */
  isProjectedVerified(record: SessionRecord): boolean {
    return this.projectedVerified.get(record) === true;
  }
  /** Remove a cached body for a record removed from the active scope. */
  discardBody(record: SessionRecord): void {
    if (record.archiveBackend && !record.observation)
      return this.deleteCached(recordKey(record));
    const key = recordKey(record);
    const entry = this.bodies.get(key);
    if (!entry) {
      this.passes.delete(key);
      return;
    }
    if (record.observation !== undefined) {
      const fingerprint = remoteFingerprint(record);
      if (
        fingerprint !== undefined &&
        entry.remoteFingerprint === fingerprint &&
        entry.remoteRef === record.observation
      )
        this.deleteCached(key);
      return;
    }
    const published = record.physicalIdentity;
    if (
      published &&
      entry.remoteFingerprint === undefined &&
      entry.realPath === published.realPath &&
      entry.dev === published.dev &&
      entry.ino === published.ino &&
      entry.size === published.size &&
      entry.mtimeMs === published.mtimeMs
    )
      this.deleteCached(key);
  }
  project(
    records: readonly SessionRecord[],
    enabled: boolean,
  ): SessionRecord[] {
    return records.map((record) => {
      const text =
        enabled && this.has(record, "project")
          ? (this.archiveBodies.get(recordKey(record))?.text ??
            this.bodies.get(recordKey(record))!.text)
          : (record.titleText ?? "");
      return { ...record, info: { ...record.info, allMessagesText: text } };
    });
  }
  forgetRemoteBody(remote: NonNullable<SessionRecord["observation"]>): void {
    if (!usableObservation(remote)) return;
    // Revoke only this observation, never a successor with the same path.
    for (const cache of [this.bodies, this.passes, this.remoteOperations])
      for (const [key, value] of cache)
        if (value.remoteRef === remote) cache.delete(key);
  }
  prune(records: readonly SessionRecord[]): void {
    const keys = new Set(records.map(recordKey));
    for (const key of this.pendingArchive.keys())
      if (!keys.has(key)) this.pendingArchive.delete(key);
    for (const key of this.archiveBodies.keys())
      if (!keys.has(key)) this.deleteCached(key);
    for (const key of this.bodies.keys())
      if (!keys.has(key)) this.deleteCached(key);
    for (const key of this.passes.keys())
      if (!keys.has(key)) this.passes.delete(key);
  }
  forgetText(
    paths: readonly string[],
    recordedInodes: readonly { dev: number; ino: number }[] = [],
  ): void {
    const lexical = new Set(paths);
    const localPaths = paths.filter(localMutationPath);
    const targets = new Set(localPaths.map((p) => resolve(p))),
      physical = new Set([...targets, ...localPaths]),
      inodes = new Set(recordedInodes.map(({ dev, ino }) => `${dev}:${ino}`));
    for (const path of targets) {
      try {
        const real = realpathSync(path),
          stat = statSync(real);
        physical.add(real);
        if (stat.isFile()) inodes.add(`${stat.dev}:${stat.ino}`);
      } catch {
        /* Removed paths still match recorded realpaths. */
      }
    }
    for (const [key, body] of this.archiveBodies)
      if (body.affected?.(physical, inodes, false)) this.deleteCached(key);
    for (const [path, entry] of this.bodies)
      if (
        entry.remoteFingerprint !== undefined
          ? entry.affected(paths, false)
          : lexical.has(path) ||
            targets.has(path) ||
            physical.has(entry.realPath) ||
            inodes.has(`${entry.dev}:${entry.ino}`)
      )
        this.deleteCached(path);
    this.epochValue++;
  }
  forgetTextUnder(directories: readonly string[], incrementEpoch = true): void {
    const dirs = directories.filter(localMutationPath).flatMap((p) => {
      const path = resolve(p);
      const values = [path];
      if (p !== path) values.push(p);
      try {
        values.push(realpathSync(path));
      } catch {
        /* Missing directories retain their lexical forms. */
      }
      return values;
    });
    const directorySet = new Set(dirs);
    for (const [key, body] of this.archiveBodies)
      if (body.affected?.(directorySet, new Set(), true))
        this.deleteCached(key);
    for (const [path, entry] of this.bodies)
      if (
        entry.remoteFingerprint !== undefined
          ? entry.affected(directories, true)
          : dirs.some((dir) =>
              [path, entry.realPath].some(
                (p) => p === dir || p.startsWith(`${dir}${sep}`),
              ),
            )
      )
        this.deleteCached(path);
    if (incrementEpoch) this.epochValue++;
  }
  applyMutation(result: MutationResult): void {
    if (result.performed || result.mutationUncertain) {
      this.pendingArchive.clear();
      for (const [key, body] of this.archiveBodies)
        if (!body.affected) this.deleteCached(key);
    }
    if (result.mutationUncertain) {
      const affected = [...result.touched, ...result.writeIntents];
      if (affected.length) this.forgetText(affected, result.successfulSessions);
      else this.clear();
      return;
    }
    if (!result.performed) return;
    const files = result.touched.filter((path) => {
      if (!localMutationPath(path)) return true;
      try {
        return !statSync(path).isDirectory();
      } catch {
        return true;
      }
    });
    if (files.length === 0 && result.touched.length > 0) return;
    if (result.touched.length === 0) {
      this.clear();
      return;
    }
    if (result.partial) {
      this.forgetTextUnder(
        [...files, ...result.writeIntents].map((path) => dirname(path)),
        false,
      );
      this.forgetText(
        [...files, ...result.writeIntents],
        result.successfulSessions,
      );
      return;
    }
    this.forgetText(result.touched, result.successfulSessions);
  }
  async scan(
    record: SessionRecord,
    options: FullTextScanOptions = {},
  ): Promise<string | undefined> {
    if (record.archiveBackend && !record.observation)
      return this.scanArchive(record, options);
    if (record.observation !== undefined)
      return await this.scanRemote(record, options);
    if (!canFullText())
      throw new FullTextCapabilityError(
        "Full-text search is unavailable: safe descriptor verification is not supported",
      );
    options.signal?.throwIfAborted();
    if (!record.archiveTarget || record.archiveTarget.descriptor.capabilities.nativeMove) assertDistinctSessionRoots();
    const expected = identity(record);
    if (!expected) return undefined;
    const path = resolve(record.info.path),
      epoch = this.epochValue,
      scanId = `text-${++nextScan}`,
      requestId = options.requestId ?? scanId;
    noteRead({ path, kind: "scan", requestId, scanId });
    noteRead({ path, kind: "fullTextVerifyTask", source: "scan" });
    let fd: number | undefined;
    try {
      noteGuard({
        kind: "full-text-before-open",
        path,
        physical: expected.realPath,
      });
      fd = openVerified(record.info.path, constants.O_RDONLY, {
        path,
        ...expected,
      });
      const buffer = Buffer.alloc(64 * 1024),
        parts: string[] = [];
      const splitter = new JsonlLineSplitter({
        decoder: createTextDecoder({ ignoreBOM: true }),
        onLine(line) {
          const text = messageText(line);
          if (text) parts.push(text);
        },
        onChunk(decodedChars, checkedChars) {
          noteRead({
            kind: "lineSplit",
            path,
            source: "full-local",
            decodedChars,
            checkedChars,
          });
        },
      });
      while (true) {
        options.signal?.throwIfAborted();
        if (!record.archiveTarget || record.archiveTarget.descriptor.capabilities.nativeMove) assertDistinctSessionRoots();
        if (!descriptorInside(fd, record, expected)) return undefined;
        const next = async (): Promise<number> => {
          options.signal?.throwIfAborted();
          if (!record.archiveTarget || record.archiveTarget.descriptor.capabilities.nativeMove) assertDistinctSessionRoots();
          if (!descriptorInside(fd!, record, expected))
            throw Error("Session descriptor changed");
          noteRead({ path, kind: "readStart", requestId, scanId });
          return await new Promise<number>((done, fail) =>
            read(fd!, buffer, 0, buffer.length, null, (error, n) =>
              error ? fail(error) : done(n),
            ),
          );
        };
        const n = options.readBlock
          ? await options.readBlock(next)
          : await next();
        noteRead({ path, kind: "readBlock", requestId, scanId, bytesRead: n });
        options.signal?.throwIfAborted();
        if (!n) break;
        splitter.push(buffer.subarray(0, n));
      }
      splitter.finish();
      options.signal?.throwIfAborted();
      if (!record.archiveTarget || record.archiveTarget.descriptor.capabilities.nativeMove) assertDistinctSessionRoots();
      if (epoch !== this.epochValue || !descriptorInside(fd, record, expected))
        return undefined;
      const text = parts.join(" ");
      if (
        options.round === undefined ||
        options.round === this.roundValue ||
        !this.bodies.has(recordKey(record))
      )
        this.bodies.set(recordKey(record), { ...expected, text });
      return text;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (
        error instanceof FullTextCapabilityError ||
        error instanceof SessionRootsOverlapError
      )
        throw error;
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private async scanArchive(
    record: SessionRecord,
    options: FullTextScanOptions,
  ) {
    const { archiveRef: ref, archiveBackend: backend } = record;
    if (
      !ref ||
      !backend ||
      record.actionable === false ||
      backend.descriptor.id !== ref.backendId
    )
      return;
    const key = archiveCacheKey(ref),
      token = Symbol(),
      epoch = this.epochValue;
    this.pendingArchive.set(key, token);
    const current = () =>
      this.pendingArchive.get(key) === token &&
      this.epochValue === epoch &&
      (options.round === undefined || options.round === this.roundValue);
    try {
      const parts: string[] = [];
      const lines = new JsonlLineSplitter({
        decoder: createTextDecoder({ ignoreBOM: true }),
        onLine(line) {
          const value = messageText(line);
          if (value) parts.push(value);
        },
      });
      for await (const chunk of backend.readSession(ref, {
        requestId: options.requestId,
        readBlock: options.readBlock,
        signal: options.signal,
      })) {
        options.signal?.throwIfAborted();
        if (!current()) return;
        lines.push(chunk);
      }
      lines.finish();
      options.signal?.throwIfAborted();
      if (!current() || (options.acceptRemote && !options.acceptRemote()))
        return;
      const text = parts.join(" ");
      this.archiveBodies.set(key, {
        text,
        affected: backend.bodyDependency?.(ref),
      });
      return text;
    } finally {
      if (this.pendingArchive.get(key) === token)
        this.pendingArchive.delete(key);
    }
  }

  private async scanRemote(
    record: SessionRecord,
    options: FullTextScanOptions = {},
  ): Promise<string | undefined> {
    const remote = record.observation;
    if (!usableObservation(remote) || record.actionable === false)
      return undefined;
    if (!canFullText())
      throw new FullTextCapabilityError(
        "Full-text search is unavailable: safe descriptor verification is not supported",
      );
    options.signal?.throwIfAborted();
    const fingerprint = remoteFingerprint(record);
    if (fingerprint === undefined) return undefined;
    const path = record.info.path;
    const key = recordKey(record);
    const epoch = this.epochValue;
    const operation = this.beginRemoteOperation(key, remote);
    try {
      if (isRemoteSummaryReused(remote)) {
        try {
          await (
            this.overrideReader ??
            record.archiveBackend?.snapshotReader ??
            this.snapshots
          ).verify(remote, options.signal);
        } catch (error) {
          options.signal?.throwIfAborted();
          if (this.ownsRemoteOperation(key, operation)) {
            this.deleteCached(key);
            invalidateRemoteBrowseSummary(remote);
          }
          throw error;
        }
      }
      if (!this.ownsRemoteOperation(key, operation)) return undefined;
      if (options.acceptRemote) {
        await (
          this.overrideReader ??
          record.archiveBackend?.snapshotReader ??
          this.snapshots
        ).check(remote, options.signal);
        options.signal?.throwIfAborted();
        if (!this.ownsRemoteOperation(key, operation)) return undefined;
        if (epoch !== this.epochValue || !options.acceptRemote())
          return undefined;
      }
      noteRead({
        path: path,
        kind: "fullTextVerifyTask",
        source: "scan",
      });

      const parts: string[] = [];
      const splitter = new JsonlLineSplitter({
        decoder: createTextDecoder({ ignoreBOM: true }),
        onLine(line) {
          const text = messageText(line);
          if (text) parts.push(text);
        },
        onChunk(decodedChars, checkedChars) {
          noteRead({
            kind: "lineSplit",
            path: path,
            source: "full-remote",
            decodedChars,
            checkedChars,
          });
        },
      });
      try {
        const affected = await (
          this.overrideReader ??
          record.archiveBackend?.snapshotReader ??
          this.snapshots
        ).read(
          remote,
          (chunk) => {
            if (epoch === this.epochValue) splitter.push(chunk);
          },
          options.signal,
        );
        splitter.finish();
        options.signal?.throwIfAborted();
        if (epoch !== this.epochValue) return undefined;
        if (!this.ownsRemoteOperation(key, operation)) return undefined;
        if (options.acceptRemote && !options.acceptRemote()) return undefined;
        const text = parts.join(" ");
        if (
          options.round === undefined ||
          options.round === this.roundValue ||
          !this.bodies.has(key)
        )
          this.bodies.set(key, {
            affected,
            text,
            remoteFingerprint: fingerprint,
            remoteRef: remote,
          });
        return text;
      } catch (error) {
        options.signal?.throwIfAborted();
        throw error;
      }
    } finally {
      this.finishRemoteOperation(key, operation);
    }
  }
}

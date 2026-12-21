import { checkCompanions } from "./storage/remote-companion-check.ts";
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
import { archiveRoot, sessionsRoot } from "../paths.ts";
import type { SessionRecord } from "../types.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import {
  createRcloneClient,
  type RcloneClient,
} from "./rclone/client.ts";
import { noteGuard } from "./guard-probe.ts";
import { noteRead } from "./io-probe.ts";
import { openVerified } from "./safe-read.ts";
import {
  assertDistinctSessionRoots,
  SessionRootsOverlapError,
} from "./session-catalog.ts";
import type { MutationResult } from "./mutation-log.ts";

interface TextEntry {
  size: number;
  mtimeMs: number;
  realPath: string;
  dev: number;
  ino: number;
  text: string;
  remoteFingerprint?: string;
}
export interface FullTextScanOptions {
  acceptRemote?: () => boolean;
  signal?: AbortSignal;
  requestId?: string;
  readBlock?: (read: () => Promise<number>) => Promise<number>;
}
export interface FullTextStoreOptions {
  remoteClient?: RcloneClient;
}
export class FullTextCapabilityError extends Error {}
let nextScan = 0;

function isRemoteIdentifier(path: string): boolean {
  return /^[A-Za-z0-9_.-]+:/.test(path);
}

function recordKey(record: SessionRecord): string {
  if (record.remote === undefined) return resolve(record.info.path);
  return `${record.info.path}\0${remoteFingerprint(record) ?? ""}`;
}

export function remoteFingerprint(record: SessionRecord): string | undefined {
  const remote = record.remote;
  if (!remote?.summary || record.actionable === false) return undefined;
  return fingerprintForRemote(remote);
}

function fingerprintForRemote(remote: NonNullable<SessionRecord["remote"]>): string {
  const summary = remote.summary!;
  return [
    remote.layout.location.target,
    remote.layout.jsonlPath,
    summary.version,
    summary.jsonl.size,
    summary.archivedAt,
    summary.modified ?? "",
    summary.messageCount,
    summary.firstEntryId ?? "",
    summary.firstMessage ?? "",
    remote.jsonl?.size ?? "",
    remote.jsonl?.modTime ?? "",
    remote.jsonl?.version ?? "",
    remote.summaryFile?.size ?? "",
    remote.summaryFile?.modTime ?? "",
    remote.summaryFile?.version ?? "",
  ].join("\0");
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
  a: Pick<TextEntry, "realPath" | "dev" | "ino" | "size" | "mtimeMs">,
  b: Pick<TextEntry, "realPath" | "dev" | "ino" | "size" | "mtimeMs">,
): boolean {
  return (
    a.realPath === b.realPath &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}
function identity(record: SessionRecord): Omit<TextEntry, "text"> | undefined {
  try {
    const path = resolve(record.info.path),
      realPath = realpathSync(path),
      stat = statSync(path),
      root = realpathSync(record.archived ? archiveRoot() : sessionsRoot()),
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
  expected: Omit<TextEntry, "text">,
): boolean {
  try {
    const stat = fstatSync(fd),
      path = realpathSync(`/proc/self/fd/${fd}`),
      root = realpathSync(record.archived ? archiveRoot() : sessionsRoot()),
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
  private readonly bodies = new Map<string, TextEntry>();
  private readonly remoteClient?: RcloneClient;
  private remoteClientInstance?: RcloneClient;
  private epochValue = 0;

  constructor(options: FullTextStoreOptions = {}) {
    this.remoteClient = options.remoteClient;
  }

  private remoteClientForScan(): RcloneClient {
    if (this.remoteClient !== undefined) return this.remoteClient;
    this.remoteClientInstance ??= createRcloneClient();
    return this.remoteClientInstance;
  }

  get epoch(): number {
    return this.epochValue;
  }
  get size(): number {
    return this.bodies.size;
  }
  clear(): void {
    this.epochValue++;
    this.bodies.clear();
  }
  has(record: SessionRecord): boolean {
    const key = recordKey(record),
      entry = this.bodies.get(key);
    if (!entry) return false;
    if (record.remote !== undefined) {
      const fingerprint = remoteFingerprint(record);
      if (fingerprint === undefined || entry.remoteFingerprint !== fingerprint) {
        this.bodies.delete(key);
        return false;
      }
      return true;
    }
    if (entry.remoteFingerprint !== undefined) {
      this.bodies.delete(key);
      return false;
    }
    const current = identity(record);
    if (!current || !sameIdentity(entry, current)) {
      this.bodies.delete(key);
      return false;
    }
    let fd: number | undefined;
    try {
      assertDistinctSessionRoots();
      fd = openVerified(record.info.path, constants.O_RDONLY, {
        path: key,
        ...current,
      });
      if (descriptorInside(fd, record, current)) return true;
    } catch {
      /* Treat a changed or unverifiable descriptor as a miss. */
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    this.bodies.delete(key);
    return false;
  }
  project(
    records: readonly SessionRecord[],
    enabled: boolean,
  ): SessionRecord[] {
    return records.map((record) => {
      const text =
        enabled && this.has(record)
          ? this.bodies.get(recordKey(record))!.text
          : (record.titleText ?? "");
      return { ...record, info: { ...record.info, allMessagesText: text } };
    });
  }
  forgetRemoteBody(remote: NonNullable<SessionRecord["remote"]>): void {
    if (remote.summary)
      this.bodies.delete(`${remote.layout.jsonlPath}\0${fingerprintForRemote(remote)}`);
  }
  prune(records: readonly SessionRecord[]): void {
    const keys = new Set(records.map(recordKey));
    for (const key of this.bodies.keys())
      if (!keys.has(key)) this.bodies.delete(key);
  }
  forgetText(
    paths: readonly string[],
    recordedInodes: readonly { dev: number; ino: number }[] = [],
  ): void {
    const lexical = new Set(paths);
    const remotePaths = new Set(paths.filter(isRemoteIdentifier));
    const localPaths = paths.filter((path) => !isRemoteIdentifier(path));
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
    for (const [path, entry] of this.bodies)
      if (
        lexical.has(path) ||
        targets.has(path) ||
        (entry.remoteFingerprint !== undefined &&
          remotePaths.has(entry.realPath)) ||
        physical.has(entry.realPath) ||
        inodes.has(`${entry.dev}:${entry.ino}`)
      )
        this.bodies.delete(path);
    this.epochValue++;
  }
  forgetTextUnder(directories: readonly string[], incrementEpoch = true): void {
    const remoteDirs = directories.filter(isRemoteIdentifier);
    const dirs = directories
      .filter((p) => !isRemoteIdentifier(p))
      .flatMap((p) => {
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
    for (const [path, entry] of this.bodies)
      if (
        (entry.remoteFingerprint !== undefined &&
          remoteDirs.some(
            (dir) =>
              entry.realPath === dir ||
              entry.realPath.startsWith(`${dir}${sep}`),
          )) ||
        dirs.some((dir) =>
          [path, entry.realPath].some(
            (p) => p === dir || p.startsWith(`${dir}${sep}`),
          ),
        )
      )
        this.bodies.delete(path);
    if (incrementEpoch) this.epochValue++;
  }
  applyMutation(result: MutationResult): void {
    if (result.mutationUncertain) {
      const affected = [...result.touched, ...result.writeIntents];
      if (affected.length) this.forgetText(affected, result.successfulSessions);
      else this.clear();
      return;
    }
    if (!result.performed) return;
    const files = result.touched.filter((path) => {
      if (isRemoteIdentifier(path)) return true;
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
    if (record.remote !== undefined)
      return await this.scanRemote(record, options);
    if (!canFullText())
      throw new FullTextCapabilityError(
        "Full-text search is unavailable: safe descriptor verification is not supported",
      );
    options.signal?.throwIfAborted();
    assertDistinctSessionRoots();
    const expected = identity(record);
    if (!expected) return undefined;
    const path = resolve(record.info.path),
      epoch = this.epochValue,
      scanId = `text-${++nextScan}`,
      requestId = options.requestId ?? scanId;
    noteRead({ path, kind: "scan", requestId, scanId });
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
        decoder = new TextDecoder("utf-8", { ignoreBOM: true }),
        parts: string[] = [];
      let pending = "";
      while (true) {
        options.signal?.throwIfAborted();
        assertDistinctSessionRoots();
        if (!descriptorInside(fd, record, expected)) return undefined;
        const next = async (): Promise<number> => {
          options.signal?.throwIfAborted();
          assertDistinctSessionRoots();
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
        pending += decoder.decode(buffer.subarray(0, n), { stream: true });
        let at = pending.indexOf("\n");
        while (at >= 0) {
          const text = messageText(pending.slice(0, at));
          if (text) parts.push(text);
          pending = pending.slice(at + 1);
          at = pending.indexOf("\n");
        }
      }
      pending += decoder.decode();
      if (pending) {
        const text = messageText(pending);
        if (text) parts.push(text);
      }
      options.signal?.throwIfAborted();
      assertDistinctSessionRoots();
      if (epoch !== this.epochValue || !descriptorInside(fd, record, expected))
        return undefined;
      const text = parts.join(" ");
      this.bodies.set(path, { ...expected, text });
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

  private async scanRemote(
    record: SessionRecord,
    options: FullTextScanOptions = {},
  ): Promise<string | undefined> {
    const remote = record.remote;
    if (!remote?.summary || record.actionable === false) return undefined;
    if (!canFullText())
      throw new FullTextCapabilityError(
        "Full-text search is unavailable: safe descriptor verification is not supported",
      );
    options.signal?.throwIfAborted();
    const fingerprint = remoteFingerprint(record);
    if (fingerprint === undefined) return undefined;
    const client = this.remoteClientForScan();
    const layout = remote.layout;
    const summary = remote.summary;
    const key = recordKey(record);
    const epoch = this.epochValue;
    if (options.acceptRemote) {
      await checkCompanions(client, { layout, summary }, options.signal);
      options.signal?.throwIfAborted();
      if (epoch !== this.epochValue || !options.acceptRemote())
        return undefined;
    }
    const expectedSize = summary.jsonl.size;
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const parts: string[] = [];
    let pending = "";
    let offset = 0;
    try {
      await client.catStream(layout.jsonlPath, (chunk) => {
        offset += chunk.length;
        if (offset > expectedSize)
          throw new Error(`Remote session body exceeded summary size: ${layout.jsonlPath}`);
        if (epoch !== this.epochValue) return;
        pending += decoder.decode(chunk, { stream: true });
        let at = pending.indexOf("\n");
        while (at >= 0) {
          const text = messageText(pending.slice(0, at));
          if (text) parts.push(text);
          pending = pending.slice(at + 1);
          at = pending.indexOf("\n");
        }
      }, options.signal ? { signal: options.signal } : {});
      if (offset !== expectedSize)
        throw new Error(
          `Remote session body ended before summary size: ${layout.jsonlPath}`,
        );
      pending += decoder.decode();
      if (pending) {
        const text = messageText(pending);
        if (text) parts.push(text);
      }
      options.signal?.throwIfAborted();
      if (epoch !== this.epochValue) return undefined;
      if (options.acceptRemote && !options.acceptRemote()) return undefined;
      const text = parts.join(" ");
      this.bodies.set(key, {
        size: expectedSize,
        mtimeMs: Date.parse(summary.archivedAt),
        realPath: layout.jsonlPath,
        dev: 0,
        ino: 0,
        text,
        remoteFingerprint: fingerprint,
      });
      return text;
    } catch (error) {
      options.signal?.throwIfAborted();
      throw error;
    }
  }
}

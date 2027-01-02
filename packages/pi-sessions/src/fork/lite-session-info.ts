// The display fallback "(no messages)" is not the Title search corpus.
// Recheck preview derivation if upstream search's messageText() source changes.
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { archiveRoot, sessionsRoot, underRoot } from "../paths.ts";
import { noteRead } from "./io-probe.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import { openVerified } from "./safe-read.ts";
import {
  createTextDecoder,
  JsonlLineSplitter,
} from "./jsonl-lines.ts";

export function isSessionName(name: string): boolean {
  return (
    name.endsWith(".jsonl") &&
    !name.endsWith("_transcript.jsonl") &&
    !name.includes(".superseded-")
  );
}

/** Lexical discovery filter; destructive accounting must additionally record the pre-delete role. */
export function isSessionFile(path: string): boolean {
  for (const root of [sessionsRoot(), archiveRoot()]) {
    const within = underRoot(root, path);
    if (!within) continue;
    const pieces = within.split("/");
    if (pieces.length !== 2) return false;
    const name = pieces[1]!;
    return isSessionName(name);
  }
  return false;
}

export type RawId = string | number | boolean | null | undefined;
export interface LiteSessionInfo {
  path: string;
  id: RawId;
  idPresent: boolean;
  cwd: string;
  name?: string;
  parentSessionPath?: string | null;
  created: Date;
  modified: Date;
  activitySource?: "message" | "header" | "mtime";
  messageCount: number;
  firstMessage?: string;
  firstEntryId?: string;
  uncertifiableTail: boolean;
  identity: {
    realPath: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs?: number;
  };
  stats: { retainedMessageTextChars: number };
}

const cache = new Map<string, LiteSessionInfo>();
let nextScan = 0;
export function clearLiteCache(): void {
  cache.clear();
}
export function forgetScanCache(paths: string | string[]): void {
  const localPaths = (typeof paths === "string" ? [paths] : paths).filter(
    (path) => !/^[A-Za-z0-9_.-]+:/.test(path),
  );
  const targets = localPaths.map((path) => resolve(path));
  const physical = new Set(targets);
  const inodes = new Set<string>();
  for (const path of targets) {
    try {
      const real = realpathSync(path),
        stat = statSync(real);
      physical.add(real);
      inodes.add(`${stat.dev}:${stat.ino}`);
    } catch {
      /* deleted paths still match captured physical names */
    }
  }
  for (const [key, value] of cache) {
    if (
      physical.has(key) ||
      physical.has(value.identity.realPath) ||
      inodes.has(`${value.identity.dev}:${value.identity.ino}`)
    )
      cache.delete(key);
  }
}

/** Preserve upstream's bounded, decoded-length retry semantics without its stale cache. */
export function readFirstEntryId(
  path: string,
  root?: string,
  onHeader?: (id: RawId) => void,
): string | undefined {
  if (!hostCapabilities().jsonl) return undefined;
  let fd: number | undefined;
  try {
    const before = statSync(path);
    if (!before.isFile()) return undefined;
    const physical = realpathSync(path);
    fd = openSync(
      physical,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    )
      return undefined;
    const rootPath = root ? realpathSync(root) : undefined;
    for (const length of [16 * 1024, 256 * 1024, 4 * 1024 * 1024]) {
      if (rootPath) {
        const part = relative(rootPath, realpathSync(`/proc/self/fd/${fd}`));
        if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`))
          return undefined;
      }
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, 0);
      noteRead({ path, kind: "firstEntry", offset: 0, length: n });
      const text = buf.subarray(0, n).toString("utf8");
      const lines = text.split("\n");
      if (onHeader && (lines.length > 1 || n === before.size)) {
        try {
          const header = JSON.parse(lines[0]!);
          if (
            header?.type === "session" &&
            (header.id == null ||
              ["string", "number", "boolean"].includes(typeof header.id))
          )
            onHeader(header.id);
        } catch {
          /* Incomplete or malformed header gives no identity. */
        }
      }
      let retry = false;
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i]!.trim();
        if (!line) continue;
        try {
          const entry = JSON.parse(line);
          return entry.type !== "session" && typeof entry.id === "string"
            ? entry.id
            : undefined;
        } catch {
          retry = text.length === length && i === lines.length - 1;
        }
        break;
      }
      if (!retry) break;
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

export type HeaderProbe =
  | { kind: "session"; id: RawId }
  | { kind: "other" }
  | { kind: "unknown" };
export function hasSessionHeader(path: string, root?: string): HeaderProbe {
  if (!hostCapabilities().jsonl) return { kind: "unknown" };
  let fd: number | undefined;
  try {
    const st = statSync(path);
    if (!st.isFile()) return { kind: "other" };
    fd = openSync(
      realpathSync(path),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino)
      return { kind: "unknown" };
    if (root) {
      const part = relative(
        realpathSync(root),
        realpathSync(`/proc/self/fd/${fd}`),
      );
      if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`))
        return { kind: "unknown" };
    }
    const buffer = Buffer.alloc(4096);
    const n = readSync(fd, buffer, 0, buffer.length, 0);
    noteRead({ path, kind: "header" });
    const newline = buffer.subarray(0, n).indexOf(10);
    if (newline < 0 && n === buffer.length && st.size > n)
      return { kind: "unknown" };
    const entry = JSON.parse(
      buffer.subarray(0, newline < 0 ? n : newline).toString("utf8"),
    );
    return entry.type === "session"
      ? { kind: "session", id: entry.id }
      : { kind: "other" };
  } catch {
    return { kind: "other" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Track cumulative live message text across all retained segments. */
export class MessageTextRetention {
  private current = 0;
  peak = 0;
  retain(text: string): string {
    this.current += text.length;
    this.peak = Math.max(this.peak, this.current);
    return text;
  }
  release(text: string): void {
    this.current -= text.length;
  }
}

function createAccumulator(
  key: string,
  identity: LiteSessionInfo["identity"],
  fileMtime: Date,
  root?: string,
  onParent?: (parent: string) => void,
  completeFirstEntry = false,
) {
  let header:
    | {
        type?: string;
        id?: RawId;
        cwd?: string;
        parentSession?: string | null;
        timestamp?: string;
      }
    | undefined;
  let name: string | undefined;
  let firstEntryId: string | undefined;
  let seenEntry = false;
  let count = 0;
  let firstMessage: string | undefined;
  const retained = new MessageTextRetention();
  let lastActivity: number | undefined;
  let invalid = false;
  let badTail = false;
  const consume = (line: string, tail: boolean): void => {
    if (!line.trim()) return;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      if (tail) badTail = true;
      return;
    }
    if (!entry) return;
    if (typeof entry !== "object") {
      if (!header) invalid = true;
      return;
    }
    if (!header) {
      if (entry.type !== "session") {
        invalid = true;
        return;
      }
      header = entry;
      if (typeof entry.parentSession === "string") onParent?.(entry.parentSession);
      return;
    }
    if (completeFirstEntry && !seenEntry) {
      seenEntry = true;
      if (entry.type !== "session" && typeof entry.id === "string") firstEntryId = entry.id;
    }
    if (entry.type === "session_info") {
      if (entry.name != null && typeof entry.name !== "string") {
        invalid = true;
        return;
      }
      name = entry.name?.trim() || undefined;
    }
    if (entry.type !== "message") return;
    count++;
    const message = entry.message;
    if (message == null) {
      invalid = true;
      return;
    }
    if (typeof message !== "object") return;
    if (
      !("content" in message) ||
      (message.role !== "user" && message.role !== "assistant")
    )
      return;
    const timestamp =
      typeof message.timestamp === "number"
        ? message.timestamp
        : new Date(entry.timestamp).getTime();
    if (!Number.isNaN(timestamp))
      lastActivity = Math.max(lastActivity ?? 0, timestamp);
    const content = message.content;
    if (typeof content !== "string" && !Array.isArray(content)) {
      invalid = true;
      return;
    }
    if (Array.isArray(content) && content.some((part) => part === null)) {
      invalid = true;
      return;
    }
    if (!firstMessage && message.role === "user") {
      let preview = "";
      if (typeof content === "string") {
        preview = content.slice(0, 4096);
      } else {
        let seenTextBlock = false;
        for (const part of content) {
          if (part.type !== "text") continue;
          if (seenTextBlock && preview.length < 4096) preview += " ";
          seenTextBlock = true;
          const value = part.text == null ? "" : String(part.text);
          preview += value.slice(0, 4096 - preview.length);
          if (preview.length >= 4096) break;
        }
      }
      if (preview) firstMessage = retained.retain(preview);
    }
  };
  return {
    consume,
    isInvalid: () => invalid,
    finish: (): LiteSessionInfo | undefined => {
      if (invalid || !header) return undefined;
      const rawId = header.id;
      if (
        rawId != null &&
        typeof rawId !== "string" &&
        typeof rawId !== "number" &&
        typeof rawId !== "boolean"
      )
        return undefined;
      if (typeof rawId === "number" && !Number.isFinite(rawId))
        return undefined;
      if (
        header.parentSession != null &&
        typeof header.parentSession !== "string"
      )
        return undefined;
      const headerTime =
        typeof header.timestamp === "string"
          ? new Date(header.timestamp).getTime()
          : NaN;
      let modified = fileMtime;
      if (typeof lastActivity === "number" && lastActivity > 0) {
        modified = new Date(lastActivity);
      } else if (Number.isFinite(headerTime)) {
        modified = new Date(headerTime);
      }
      const info: LiteSessionInfo = {
        path: key,
        id: rawId,
        idPresent: Object.hasOwn(header, "id"),
        cwd: typeof header.cwd === "string" ? header.cwd : "",
        name,
        parentSessionPath: header.parentSession,
        // The SDK passes the raw header value to Date; null and missing differ.
        created: new Date(header.timestamp as string),
        modified,
        activitySource: lastActivity && lastActivity > 0 ? "message" : Number.isFinite(headerTime) ? "header" : "mtime",
        messageCount: count,
        firstMessage,
        firstEntryId: completeFirstEntry ? firstEntryId : readFirstEntryId(key, root),
        uncertifiableTail: badTail,
        identity,
        stats: { retainedMessageTextChars: retained.peak },
      };
      return info;
    },
  };
}

/* Mutation primitives are synchronous: use the same parser on a verified fd. */
export function readLiteSessionInfoSync(
  path: string,
  root: string,
  options?: { strictIO?: boolean; onParent?: (parent: string) => void; completeFirstEntry?: boolean },
): LiteSessionInfo | undefined {
  const key = resolve(path);
  let fd: number | undefined;
  try {
    const stat = statSync(key);
    if (
      !stat.isFile() ||
      !Number.isSafeInteger(stat.dev) ||
      stat.dev < 0 ||
      !Number.isSafeInteger(stat.ino) ||
      stat.ino <= 0
    )
      return undefined;
    const identity = {
      realPath: realpathSync(key),
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
    cache.delete(key);
    const scanId = String(++nextScan),
      requestId = scanId;
    noteRead({ path: key, kind: "scan", requestId, scanId });
    fd = openVerified(key, constants.O_RDONLY, { path: key, ...identity });
    const rootPath = realpathSync(root),
      buffer = Buffer.alloc(64 * 1024);
    const accumulator = createAccumulator(key, identity, stat.mtime, root, options?.onParent, options?.completeFirstEntry);
    const splitter = new JsonlLineSplitter({
      decoder: createTextDecoder({ ignoreBOM: true }),
      onLine(line, tail) {
        accumulator.consume(line, tail);
        return accumulator.isInvalid();
      },
      onChunk(decodedChars, checkedChars) {
        noteRead({
          kind: "lineSplit",
          path: key,
          source: "lite-sync",
          decodedChars,
          checkedChars,
        });
      },
    });
    while (true) {
      const part = relative(rootPath, realpathSync(`/proc/self/fd/${fd}`));
      if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`))
        return undefined;
      noteRead({ path: key, kind: "readStart", requestId, scanId });
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      noteRead({ path: key, kind: "readBlock", requestId, scanId, bytesRead });
      if (!bytesRead) break;
      splitter.push(buffer.subarray(0, bytesRead));
      if (splitter.stopped) return undefined;
    }
    splitter.finish();
    const info = accumulator.finish(),
      after = fstatSync(fd),
      current = statSync(key);
    if (
      !info ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      realpathSync(key) !== identity.realPath
    )
      return undefined;
    if (after.size === identity.size && after.mtimeMs === identity.mtimeMs)
      cache.set(key, info);
    return info;
  } catch (error) {
    if (options?.strictIO) throw error;
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Return raw SDK-shaped metadata without accumulating a full-text corpus. */
export async function readLiteSessionInfo(
  path: string,
  options: {
    signal?: AbortSignal;
    fresh?: boolean;
    requestId?: string;
    root?: string;
    // Injectable read wrapper for deterministic in-flight cancellation tests.
    readBlock?: (read: () => Promise<number>) => Promise<number>;
  } = {},
): Promise<LiteSessionInfo | undefined> {
  options.signal?.throwIfAborted();
  if (!hostCapabilities().jsonl) return undefined;
  const key = resolve(path);
  let identity: LiteSessionInfo["identity"];
  let fileMtime: Date;
  try {
    const stat = statSync(key);
    if (
      !stat.isFile() ||
      !Number.isSafeInteger(stat.dev) ||
      stat.dev < 0 ||
      !Number.isSafeInteger(stat.ino) ||
      stat.ino <= 0
    )
      return undefined;
    fileMtime = stat.mtime;
    identity = {
      realPath: realpathSync(key),
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
  } catch {
    return undefined;
  }
  if (options.root) {
    try {
      const root = realpathSync(options.root),
        part = relative(root, identity.realPath);
      if (isAbsolute(part) || part === ".." || part.startsWith(`..${sep}`))
        return undefined;
    } catch {
      return undefined;
    }
  }
  const prior = cache.get(key);
  if (
    !options.fresh &&
    prior &&
    Object.keys(identity).every(
      (k) =>
        identity[k as keyof typeof identity] ===
        prior.identity[k as keyof typeof identity],
    )
  )
    return prior;
  if (options.fresh) cache.delete(key);
  const scanId = String(++nextScan);
  const requestId = options.requestId ?? scanId;
  noteRead({ path: key, kind: "scan", requestId, scanId });
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      identity.realPath,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== identity.dev ||
      opened.ino !== identity.ino
    )
      return undefined;
    const root = options.root ? realpathSync(options.root) : undefined;
    const belongsToRoot = (): boolean => {
      if (!root) return true;
      const actual = realpathSync(`/proc/self/fd/${handle!.fd}`);
      const part = relative(root, actual);
      return (
        part === "" ||
        (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
      );
    };
    if (!belongsToRoot()) return undefined;
    const buffer = Buffer.alloc(64 * 1024);
    const accumulator = createAccumulator(
      key,
      identity,
      fileMtime,
      options.root,
    );
    const splitter = new JsonlLineSplitter({
      decoder: createTextDecoder({ ignoreBOM: true }),
      onLine(line, tail) {
        accumulator.consume(line, tail);
        return accumulator.isInvalid();
      },
      onChunk(decodedChars, checkedChars) {
        noteRead({
          kind: "lineSplit",
          path: key,
          source: "lite-async",
          decodedChars,
          checkedChars,
        });
      },
    });
    while (true) {
      options.signal?.throwIfAborted();
      if (!belongsToRoot()) return undefined;
      const read = async (): Promise<number> => {
        options.signal?.throwIfAborted();
        if (!belongsToRoot())
          throw new Error("Session descriptor left its tree");
        noteRead({ path: key, kind: "readStart", requestId, scanId });
        return (await handle!.read(buffer, 0, buffer.length, null)).bytesRead;
      };
      const bytesRead = options.readBlock
        ? await options.readBlock(read)
        : await read();
      noteRead({ path: key, kind: "readBlock", requestId, scanId, bytesRead });
      options.signal?.throwIfAborted();
      if (bytesRead === 0) break;
      splitter.push(buffer.subarray(0, bytesRead));
      if (splitter.stopped) return undefined;
    }
    splitter.finish();
    const info = accumulator.finish();
    if (!info) return undefined;
    const after = await handle.stat();
    const current = statSync(key);
    if (
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      realpathSync(key) !== identity.realPath
    )
      return undefined;
    if (after.size === identity.size && after.mtimeMs === identity.mtimeMs)
      cache.set(key, info);
    return info;
  } catch {
    options.signal?.throwIfAborted();
    return undefined;
  } finally {
    await handle?.close();
  }
}

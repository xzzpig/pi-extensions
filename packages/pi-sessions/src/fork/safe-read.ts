import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { sessionsRoot, underRoot } from "../paths.ts";
import { mountedArchiveRoot } from "./storage/config.ts";
import type { FileIdentity } from "./file-identity.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import { readGuardedFd } from "./guarded-fd-read.ts";
import { noteRead } from "./io-probe.ts";
import { JsonlLineSplitter } from "./jsonl-lines.ts";

function sessionRootFor(file: string): string {
  if (underRoot(sessionsRoot(), file) !== undefined) return sessionsRoot();
  const mounted = mountedArchiveRoot();
  if (mounted !== undefined)
    return underRoot(mounted, file) !== undefined ? mounted : sessionsRoot();
  throw new Error("Unsafe session access");
}

export function openVerified(
  file: string,
  flags: number,
  expected?: FileIdentity,
): number {
  const root = sessionRootFor(file);
  if (
    underRoot(root, file) === undefined ||
    !hostCapabilities().jsonl ||
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_NONBLOCK !== "number"
  )
    throw new Error("Unsafe session access");
  const rootPath = realpathSync(root),
    target = realpathSync(file),
    before = statSync(target);
  const inside = (path: string): boolean => {
    const part = relative(rootPath, path);
    return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
  };
  if (
    !before.isFile() ||
    !inside(target) ||
    (expected &&
      (expected.realPath !== target ||
        expected.dev !== before.dev ||
        expected.ino !== before.ino))
  )
    throw new Error("Unsafe session access");
  const fd = openSync(
    target,
    flags | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const actual = fstatSync(fd);
    if (
      !actual.isFile() ||
      actual.dev !== before.dev ||
      actual.ino !== before.ino ||
      !inside(realpathSync(`/proc/self/fd/${fd}`))
    )
      throw new Error("Session identity changed");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export class InvalidSessionUtf8Error extends Error {}

/** Bind reads to a verified regular-file descriptor. */
export function readSafeSessionFile(
  file: string,
  expected?: FileIdentity,
): string {
  const fd = openVerified(file, constants.O_RDONLY, expected);
  try {
    const root = realpathSync(sessionRootFor(file));
    const bytes = readGuardedFd(fd, root, file);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      );
    } catch {
      throw new InvalidSessionUtf8Error("Session contains invalid UTF-8");
    }
  } finally {
    closeSync(fd);
  }
}

/** Match the SDK's first parseable entry, without opening the file for writing. */
export function readSdkHeaderId(
  file: string,
  expected?: FileIdentity,
  expectedCwd?: string,
): string | undefined {
  let fd: number | undefined;
  try {
    fd = openVerified(file, constants.O_RDONLY, expected);
    const root = realpathSync(sessionRootFor(file));
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let result: { valid: boolean; id?: string } | undefined;
    const candidate = (
      line: string,
    ): { valid: boolean; id?: string } | undefined => {
      if (!line.trim()) return undefined;
      try {
        const value: unknown = JSON.parse(line);
        if (!value) return undefined;
        if (typeof value !== "object") return { valid: false };
        const entry = value as { type?: unknown; id?: unknown; cwd?: unknown };
        if (expectedCwd !== undefined && entry.cwd !== expectedCwd)
          return { valid: false };
        return entry.type === "session" && typeof entry.id === "string"
          ? { valid: true, id: entry.id }
          : { valid: false };
      } catch {
        return undefined;
      }
    };
    const splitter = new JsonlLineSplitter({
      decoder: {
        write: (chunk) => decoder.write(chunk),
        end: () => decoder.end(),
      },
      onLine(line) {
        const decision = candidate(line);
        if (!decision) return false;
        result = decision;
        return true;
      },
      onChunk(decodedChars, checkedChars) {
        noteRead({
          kind: "lineSplit",
          path: file,
          source: "sdk-header",
          decodedChars,
          checkedChars,
        });
      },
    });
    while (true) {
      const part = relative(root, realpathSync(`/proc/self/fd/${fd}`));
      if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
        return undefined;
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) {
        splitter.finish();
        break;
      }
      splitter.push(buffer.subarray(0, n));
      if (splitter.stopped) break;
    }
    return result?.valid ? result.id : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Bind appends to a verified regular-file descriptor. */
export function appendSafeSessionFile(
  file: string,
  text: string,
  expected?: FileIdentity,
): void {
  const fd = openVerified(
    file,
    constants.O_WRONLY | constants.O_APPEND,
    expected,
  );
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

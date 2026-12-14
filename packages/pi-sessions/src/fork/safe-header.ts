import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import {
  archiveRoot,
  sessionsRoot,
  underRoot,
  type HeaderLite,
} from "../paths.ts";
import { noteRead } from "./io-probe.ts";
import { noteGuard } from "./guard-probe.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import type { RawId } from "./lite-session-info.ts";

export interface SafeHeader extends HeaderLite {
  rawId?: RawId;
  type?: unknown;
}

/** A bounded, regular-file-only header read bound to an in-tree descriptor. */
export function readSafeHeader(file: string): SafeHeader | undefined {
  let fd: number | undefined;
  if (
    !hostCapabilities().jsonl ||
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_NONBLOCK !== "number"
  )
    return undefined;
  try {
    const root =
      underRoot(sessionsRoot(), file) !== undefined
        ? sessionsRoot()
        : underRoot(archiveRoot(), file) !== undefined
          ? archiveRoot()
          : undefined;
    if (!root) return undefined;
    const realRoot = realpathSync(root);
    const physical = realpathSync(file);
    const part = relative(realRoot, physical);
    if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
      return undefined;
    const before = statSync(physical);
    if (!before.isFile()) return undefined;
    noteGuard({ kind: "header-before-open", path: file });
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
    const actual = relative(realRoot, realpathSync(`/proc/self/fd/${fd}`));
    if (actual === ".." || actual.startsWith(`..${sep}`) || isAbsolute(actual))
      return undefined;
    const buffer = Buffer.alloc(4096);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    noteRead({ kind: "header", path: file });
    const line = buffer.subarray(0, size).toString("utf8").split("\n")[0];
    if (!line) return undefined;
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value))
      return undefined;
    const obj = value as Record<string, unknown>;
    return {
      ...(typeof obj.id === "string" ? { id: obj.id } : {}),
      ...(typeof obj.cwd === "string" ? { cwd: obj.cwd } : {}),
      ...(typeof obj.parentSession === "string"
        ? { parentSession: obj.parentSession }
        : {}),
      ...(obj.id === null ||
      ["string", "number", "boolean"].includes(typeof obj.id)
        ? { rawId: obj.id as RawId }
        : {}),
      type: obj.type,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

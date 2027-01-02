import { noteRead } from "./io-probe.ts";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { archiveRoot, underRoot } from "../paths.ts";
import { noteGuard } from "./guard-probe.ts";
import { readGuardedFd } from "./guarded-fd-read.ts";
import type { MutationScope } from "./mutation-log.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import {
  readLiteSessionInfo,
  readLiteSessionInfoSync,
  type LiteSessionInfo,
  type RawId,
} from "./lite-session-info.ts";

export interface ArchiveSidecar {
  version: 1;
  id: string | number | boolean | null;
  idPresent: boolean;
  idNegativeZero: boolean;
  name?: string | null;
  cwd: string;
  parentSessionPath?: string | null;
  parentPresent?: boolean;
  firstEntryId: string | null;
  firstMessage: string | null;
  created: string | null;
  modified: string | null;
  archivedAt: string;
  messageCount: number;
  jsonl: { size: number; mtimeMs: number; dev: number; ino: number };
}
export interface RebuildOptions {
  archivedAt?: Date | string;
  signal?: AbortSignal;
  requestId?: string;
  readBlock?: (read: () => Promise<number>) => Promise<number>;
}
export interface RebuildResult {
  info?: LiteSessionInfo;
  sidecar?: ArchiveSidecar;
  archivedAt?: string;
  reason?: "identity-changed" | "capability-unavailable";
  status: "written" | "pending" | "rejected";
}

export class SidecarCapabilityError extends Error {}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}
function physicalArchive(file: string): string {
  if (underRoot(archiveRoot(), file) === undefined)
    throw new Error("Not an archived session");
  const root = realpathSync(archiveRoot()),
    real = realpathSync(file);
  if (!inside(root, real) || !statSync(real).isFile())
    throw new Error("Session outside archive tree");
  return real;
}
export function sidecarPath(file: string): string {
  const real = physicalArchive(file);
  if (!real.endsWith(".jsonl")) throw new Error("Not a JSONL file");
  return `${real.slice(0, -6)}.meta.json`;
}
function safeMetadata(file: string): Record<string, unknown> | undefined {
  let fd: number | undefined;
  try {
    if (
      !hostCapabilities().metadata ||
      typeof constants.O_NOFOLLOW !== "number" ||
      typeof constants.O_NONBLOCK !== "number"
    )
      return undefined;
    const root = realpathSync(archiveRoot());
    const before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
      return undefined;
    const path = realpathSync(file);
    if (!inside(root, path)) return undefined;
    noteGuard({ kind: "metadata-before-open", path: file });
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      !inside(root, realpathSync(`/proc/self/fd/${fd}`))
    )
      return undefined;
    const value: unknown = JSON.parse(
      readGuardedFd(fd, root, file, true).toString("utf8"),
    );
    return record(value) ? value : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function date(value: unknown, nullable: boolean): boolean {
  return (
    (nullable && value === null) ||
    (typeof value === "string" && Number.isFinite(Date.parse(value)))
  );
}
function optionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}
function valid(
  value: unknown,
  fingerprint: ArchiveSidecar["jsonl"],
): value is ArchiveSidecar {
  if (!record(value) || value.version !== 1 || !record(value.jsonl))
    return false;
  const id = value.id;
  if (
    id !== null &&
    typeof id !== "string" &&
    typeof id !== "boolean" &&
    !(typeof id === "number" && Number.isFinite(id))
  )
    return false;
  if (
    typeof value.idPresent !== "boolean" ||
    typeof value.idNegativeZero !== "boolean"
  )
    return false;
  if (!value.idPresent && id !== null) return false;
  if (
    value.idNegativeZero &&
    (!value.idPresent || typeof id !== "number" || id !== 0)
  )
    return false;
  if (
    typeof value.cwd !== "string" ||
    !optionalString(value.name) ||
    typeof value.parentPresent !== "boolean" ||
    !optionalString(value.parentSessionPath)
  )
    return false;
  if (value.parentPresent && value.parentSessionPath === undefined)
    return false;
  if (!value.parentPresent && value.parentSessionPath !== null) return false;
  if (!(value.firstEntryId === null || typeof value.firstEntryId === "string"))
    return false;
  if (
    !(
      value.firstMessage === null ||
      (typeof value.firstMessage === "string" &&
        value.firstMessage.length <= 4096)
    )
  )
    return false;
  if (
    !date(value.created, true) ||
    !date(value.modified, true) ||
    !date(value.archivedAt, false) ||
    typeof value.archivedAt !== "string" ||
    !/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value.archivedAt,
    )
  )
    return false;
  if (
    !Number.isInteger(value.messageCount) ||
    (value.messageCount as number) < 0
  )
    return false;
  const jsonl = value.jsonl;
  return (
    ["size", "mtimeMs", "dev", "ino"].every(
      (k) =>
        typeof jsonl[k] === "number" &&
        Number.isFinite(jsonl[k]) &&
        jsonl[k] === fingerprint[k as keyof typeof fingerprint],
    ) &&
    Number.isInteger(jsonl.dev) &&
    Number.isInteger(jsonl.ino)
  );
}
function fingerprint(file: string): ArchiveSidecar["jsonl"] & { ctimeMs: number } {
  noteRead({ kind: "stat", path: file });
  const stat = statSync(file);
  if (
    !Number.isSafeInteger(stat.dev) ||
    stat.dev < 0 ||
    !Number.isSafeInteger(stat.ino) ||
    stat.ino <= 0
  )
    throw new Error("Reliable session identity is unavailable");
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    dev: stat.dev,
    ino: stat.ino,
  };
}
export function readSidecar(file: string): ArchiveSidecar | undefined {
  try {
    const real = physicalArchive(file),
      value = safeMetadata(sidecarPath(file));
    if (physicalArchive(file) !== real) return undefined;
    return valid(value, fingerprint(file)) ? value : undefined;
  } catch {
    return undefined;
  }
}
export function hydrateSidecar(
  file: string,
  sidecar: ArchiveSidecar,
): LiteSessionInfo {
  const physical = physicalArchive(file),
    current = fingerprint(file),
    id: RawId = !sidecar.idPresent
      ? undefined
      : sidecar.idNegativeZero
        ? -0
        : sidecar.id;
  if (!sameFingerprint(current, sidecar.jsonl))
    throw new Error("Sidecar identity changed");
  return {
    path: resolve(file),
    id,
    idPresent: sidecar.idPresent,
    cwd: sidecar.cwd,
    name: sidecar.name ?? undefined,
    parentSessionPath: sidecar.parentPresent
      ? sidecar.parentSessionPath
      : undefined,
    created:
      sidecar.created === null ? new Date(NaN) : new Date(sidecar.created),
    modified:
      sidecar.modified === null ? new Date(NaN) : new Date(sidecar.modified),
    messageCount: sidecar.messageCount,
    firstMessage: sidecar.firstMessage ?? undefined,
    firstEntryId: sidecar.firstEntryId ?? undefined,
    uncertifiableTail: false,
    identity: { realPath: physical, ...sidecar.jsonl, ctimeMs: current.ctimeMs },
    stats: { retainedMessageTextChars: sidecar.firstMessage?.length ?? 0 },
  };
}
function iso(value: Date): string | null {
  return Number.isFinite(value.getTime()) ? value.toISOString() : null;
}
function trustedLegacyDate(
  file: string,
  id: RawId,
  mtimeMs: number,
): string | undefined {
  if (typeof id !== "string") return undefined;
  const legacy = safeMetadata(join(archiveRoot(), "index.json"));
  if (!record(legacy)) return undefined;
  const key = relative(realpathSync(archiveRoot()), file),
    entry = legacy[key];
  if (!record(entry) || entry.id !== id || typeof entry.archivedAt !== "string")
    return undefined;
  const time = Date.parse(entry.archivedAt);
  return Number.isFinite(time) && time >= mtimeMs
    ? new Date(time).toISOString()
    : undefined;
}
function construct(info: LiteSessionInfo, archivedAt: string): ArchiveSidecar {
  return {
    version: 1,
    id: info.id ?? null,
    idPresent: info.idPresent,
    idNegativeZero: Object.is(info.id, -0),
    name: info.name ?? null,
    cwd: info.cwd,
    parentSessionPath: info.parentSessionPath ?? null,
    parentPresent: info.parentSessionPath !== undefined,
    firstEntryId: info.firstEntryId ?? null,
    firstMessage: info.firstMessage ?? null,
    created: iso(info.created),
    modified: iso(info.modified),
    archivedAt,
    messageCount: info.messageCount,
    jsonl: {
      size: info.identity.size,
      mtimeMs: info.identity.mtimeMs,
      dev: info.identity.dev,
      ino: info.identity.ino,
    },
  };
}
function sameFingerprint(
  a: ArchiveSidecar["jsonl"],
  b: ArchiveSidecar["jsonl"],
): boolean {
  return (
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

/** Atomic installation through a verified directory fd, never through a mutable alias. */
export function writeSidecar(
  file: string,
  value: ArchiveSidecar,
  signal?: AbortSignal,
): void {
  const real = physicalArchive(file),
    root = realpathSync(archiveRoot()),
    directory = dirname(real),
    before = statSync(directory);
  if (!sameFingerprint(fingerprint(real), value.jsonl))
    throw new Error("Session fingerprint changed");
  if (
    !hostCapabilities().directory ||
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_NONBLOCK !== "number" ||
    typeof constants.O_DIRECTORY !== "number"
  )
    throw new SidecarCapabilityError("Safe sidecar installation unavailable");
  const base = basename(sidecarPath(file));
  const fd = openSync(
    directory,
    constants.O_RDONLY |
      constants.O_DIRECTORY |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW,
  );
  const temp = `.${base}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`,
    baseFd = `/proc/self/fd/${fd}`,
    tempPath = join(baseFd, temp),
    finalPath = join(baseFd, base);
  let created = false,
    installed = false;
  try {
    const check = () => {
      const d = fstatSync(fd);
      let descriptor: string;
      try {
        descriptor = realpathSync(baseFd);
      } catch {
        throw new SidecarCapabilityError(
          "Cannot verify sidecar directory descriptor",
        );
      }
      if (
        d.dev !== before.dev ||
        d.ino !== before.ino ||
        !inside(root, descriptor) ||
        realpathSync(file) !== real ||
        !sameFingerprint(fingerprint(file), value.jsonl)
      )
        throw new Error("Session or directory identity changed");
    };
    check();
    const out = openSync(
      tempPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    try {
      writeFileSync(out, `${JSON.stringify(value)}\n`);
    } finally {
      closeSync(out);
    }
    check();
    noteGuard({ kind: "sidecar-before-install", path: file });
    signal?.throwIfAborted();
    renameSync(tempPath, finalPath);
    created = false;
    installed = true;
    check();
  } catch (error) {
    if (installed) {
      try {
        unlinkSync(finalPath);
      } catch {
        /* fingerprint prevents stale certification */
      }
    }
    throw error;
  } finally {
    if (created) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* remove only this writer's temp */
      }
    }
    closeSync(fd);
  }
}

/** Remove a sidecar through a verified parent fd; failure must block slot reuse. */
export function removeSidecar(file: string, mutation?: MutationScope): void {
  const root = realpathSync(archiveRoot());
  let physical = resolve(file);
  try {
    physical = physicalArchive(file);
  } catch {
    const parent = realpathSync(dirname(file));
    if (!inside(root, parent)) throw new Error("Unsafe sidecar directory");
    physical = join(parent, basename(file));
  }
  const directory = dirname(physical),
    target = join(directory, `${basename(physical, ".jsonl")}.meta.json`);
  if (!inside(root, directory)) throw new Error("Unsafe sidecar directory");
  try {
    lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (
    !hostCapabilities().directory ||
    typeof constants.O_DIRECTORY !== "number" ||
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_NONBLOCK !== "number"
  )
    throw new SidecarCapabilityError("Safe sidecar removal unavailable");
  const before = statSync(directory);
  const fd = openSync(
    directory,
    constants.O_RDONLY |
      constants.O_DIRECTORY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd),
      descriptor = realpathSync(`/proc/self/fd/${fd}`);
    if (
      !opened.isDirectory() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      !inside(root, descriptor) ||
      realpathSync(directory) !== directory
    )
      throw new Error("Sidecar directory identity changed");
    try {
      unlinkSync(`/proc/self/fd/${fd}/${basename(target)}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    mutation?.recordTouched(target);
  } finally {
    closeSync(fd);
  }
}

/* Synchronous maintenance for move/restore/shutdown primitives. */
export function rebuildSidecarSync(
  file: string,
  options: { archivedAt?: string | Date } = {},
): RebuildResult {
  let real: string;
  try {
    real = physicalArchive(file);
  } catch {
    return { status: "rejected" };
  }
  const old = readSidecar(file);
  let last: LiteSessionInfo | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    let before: ArchiveSidecar["jsonl"];
    try {
      before = fingerprint(real);
    } catch {
      return { status: "rejected" };
    }
    const info = readLiteSessionInfoSync(file, archiveRoot());
    if (!info) return { status: "rejected" };
    last = info;
    let after: ArchiveSidecar["jsonl"];
    try {
      if (physicalArchive(file) !== real)
        return { status: "rejected", reason: "identity-changed" };
      after = fingerprint(file);
    } catch {
      return { status: "rejected", reason: "identity-changed" };
    }
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      info.identity.dev !== after.dev ||
      info.identity.ino !== after.ino
    )
      return { status: "rejected", reason: "identity-changed" };
    if (
      !sameFingerprint(before, after) ||
      !sameFingerprint(info.identity, after)
    )
      continue;
    const chosen =
      options.archivedAt instanceof Date
        ? iso(options.archivedAt)
        : options.archivedAt;
    const archivedAt =
      (chosen && Number.isFinite(Date.parse(chosen))
        ? new Date(chosen).toISOString()
        : undefined) ??
      (old && sameFingerprint(old.jsonl, after) ? old.archivedAt : undefined) ??
      trustedLegacyDate(real, info.id, after.mtimeMs) ??
      iso(info.modified) ??
      new Date(after.mtimeMs).toISOString();
    if (info.uncertifiableTail) return { info, archivedAt, status: "pending" };
    const sidecar = construct(info, archivedAt);
    try {
      writeSidecar(file, sidecar);
      return { info, sidecar, status: "written" };
    } catch {
      try {
        const current = fingerprint(file);
        if (
          physicalArchive(file) !== real ||
          current.dev !== after.dev ||
          current.ino !== after.ino
        )
          return { status: "rejected", reason: "identity-changed" };
      } catch {
        return { status: "rejected", reason: "identity-changed" };
      }
      return { info, archivedAt, status: "pending" };
    }
  }
  return last
    ? {
        info: last,
        archivedAt:
          iso(last.modified) ?? new Date(last.identity.mtimeMs).toISOString(),
        status: "pending",
      }
    : { status: "rejected" };
}

/** Stable scans are certified; unstable or unwritable results remain usable but pending. */
export async function rebuildSidecar(
  file: string,
  options: RebuildOptions & { readOnly?: boolean } = {},
): Promise<RebuildResult> {
  let last: LiteSessionInfo | undefined;
  let real: string;
  try {
    real = physicalArchive(file);
  } catch {
    return { status: "rejected" };
  }
  const old = readSidecar(file);
  for (let attempt = 0; attempt < 2; attempt++) {
    options.signal?.throwIfAborted();
    let before: ArchiveSidecar["jsonl"];
    try {
      before = fingerprint(real);
    } catch {
      return { status: "rejected" };
    }
    const info = await readLiteSessionInfo(file, {
      root: archiveRoot(),
      fresh: true,
      signal: options.signal,
      requestId: options.requestId,
      readBlock: options.readBlock,
    });
    if (!info) {
      try {
        const now = fingerprint(file);
        if (
          physicalArchive(file) !== real ||
          now.dev !== before.dev ||
          now.ino !== before.ino
        )
          return { status: "rejected", reason: "identity-changed" };
      } catch {
        return { status: "rejected", reason: "identity-changed" };
      }
      return { status: "rejected" };
    }
    last = info;
    let after: ArchiveSidecar["jsonl"];
    try {
      if (physicalArchive(file) !== real)
        return { status: "rejected", reason: "identity-changed" };
      after = fingerprint(file);
    } catch {
      return { status: "rejected", reason: "identity-changed" };
    }
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      info.identity.dev !== after.dev ||
      info.identity.ino !== after.ino
    )
      return { status: "rejected", reason: "identity-changed" };
    if (
      !sameFingerprint(before, after) ||
      !sameFingerprint(info.identity, after)
    )
      continue;
    const chosen =
      options.archivedAt instanceof Date
        ? iso(options.archivedAt)
        : options.archivedAt;
    const archivedAt =
      (chosen && Number.isFinite(Date.parse(chosen))
        ? new Date(chosen).toISOString()
        : undefined) ??
      (old && sameFingerprint(old.jsonl, after) ? old.archivedAt : undefined) ??
      trustedLegacyDate(real, info.id, after.mtimeMs) ??
      iso(info.modified) ??
      new Date(after.mtimeMs).toISOString();
    if (options.readOnly || info.uncertifiableTail) return { info, archivedAt, status: "pending" };
    const sidecar = construct(info, archivedAt);
    options.signal?.throwIfAborted();
    try {
      writeSidecar(file, sidecar, options.signal);
      return { info, sidecar, status: "written" };
    } catch (error) {
      options.signal?.throwIfAborted();
      try {
        const now = fingerprint(file);
        if (
          physicalArchive(file) !== real ||
          now.dev !== after.dev ||
          now.ino !== after.ino
        )
          return { status: "rejected", reason: "identity-changed" };
      } catch {
        return { status: "rejected", reason: "identity-changed" };
      }
      return {
        info,
        archivedAt,
        status: "pending",
        ...(error instanceof SidecarCapabilityError
          ? { reason: "capability-unavailable" as const }
          : {}),
      };
    }
  }
  return last
    ? {
        info: last,
        archivedAt:
          iso(last.modified) ?? new Date(last.identity.mtimeMs).toISOString(),
        status: "pending",
      }
    : { status: "rejected" };
}

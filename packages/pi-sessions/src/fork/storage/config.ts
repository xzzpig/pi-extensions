import { lstatSync, realpathSync, statSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** Environment variable selecting the single archive location. */
export const ARCHIVE_DIR_ENV = "PI_SESSIONS_ARCHIVE_DIR";

export const CROSS_DEVICE_HINT =
  "Cross-device archive moves are not supported; configure PI_SESSIONS_ARCHIVE_DIR with an rclone:// remote instead.";

export class ArchiveConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ArchiveConfigError";
  }
}

export class CrossDeviceArchiveError extends Error {
  readonly code = "EXDEV";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CrossDeviceArchiveError";
  }
}

export interface LocalArchiveLocation {
  kind: "local";
  root: string;
}

export interface RcloneArchiveLocation {
  kind: "rclone";
  remote: string;
  directory: string;
  /** Literal rclone path, e.g. `nas:pi-sessions`. */
  target: string;
}

export type ArchiveLocation = LocalArchiveLocation | RcloneArchiveLocation;

export interface ArchiveLocationOptions {
  agentDir?: string;
  homeDir?: string;
  liveRoot?: string;
  /**
   * Config resolution validates overlap with the active root. paths.ts opts
   * out only because its existing `assertDistinctSessionRoots` owns that
   * check (and its error type) at the operation boundary.
   */
  validateOverlap?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}

/** Resolve missing components against an existing ancestor without following dangling links. */
export function resolvedProspective(path: string): string {
  const suffix: string[] = [];
  let current = resolve(path);
  while (true) {
    try {
      return join(realpathSync(current), ...suffix.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        lstatSync(current);
        throw new Error(`Cannot resolve archive root component: ${current}`);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT")
          throw statError;
      }
      const parent = dirname(current);
      if (parent === current) throw error;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

function validateLocalRoot(
  root: string,
  liveRoot: string,
  validateOverlap = true,
): void {
  try {
    let rootExists = false;
    try {
      lstatSync(root);
      rootExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (rootExists && !statSync(root).isDirectory())
      throw new ArchiveConfigError(
        `PI_SESSIONS_ARCHIVE_DIR must be a directory: ${root}`,
      );
    if (!validateOverlap) return;
    const live = resolvedProspective(liveRoot);
    const archived = resolvedProspective(root);
    if (within(live, archived) || within(archived, live))
      throw new ArchiveConfigError(
        `PI_SESSIONS_ARCHIVE_DIR overlaps the active sessions directory: ${root}`,
      );
  } catch (error) {
    if (error instanceof ArchiveConfigError) throw error;
    throw new ArchiveConfigError(
      `Invalid archive location ${root}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/** Parse and validate a literal rclone:// URI; credentials and options are rejected. */
export function parseRcloneLocation(uri: string): RcloneArchiveLocation {
  if (!uri.startsWith("rclone://"))
    throw new ArchiveConfigError(
      "Archive rclone location must use rclone://<remote>/<directory>",
    );
  const rest = uri.slice("rclone://".length);
  if (rest === "" || /\p{Cc}/u.test(rest) || /[?#\\]/.test(rest))
    throw new ArchiveConfigError(
      "Archive rclone location contains unsupported characters or options",
    );
  const slash = rest.indexOf("/");
  if (slash <= 0)
    throw new ArchiveConfigError(
      "Archive rclone location needs a named remote and a non-empty relative directory",
    );
  const remote = rest.slice(0, slash);
  const directory = rest.slice(slash + 1);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remote))
    throw new ArchiveConfigError(
      "Invalid rclone remote name; use only a configured remote name",
    );
  if (!directory || directory.startsWith("/") || directory.endsWith("/"))
    throw new ArchiveConfigError(
      "Archive rclone location needs a non-empty relative directory",
    );
  const parts = directory.split("/");
  if (
    parts.some(
      (part) =>
        part === "" || part === "." || part === ".." || part.includes(":"),
    )
  )
    throw new ArchiveConfigError(
      "Archive rclone directory must be a relative path without empty, absolute, escaping, or credential/option components",
    );
  return {
    kind: "rclone",
    remote,
    directory,
    target: `${remote}:${directory}`,
  };
}

export function parseArchiveLocation(
  raw: string | undefined,
  options: ArchiveLocationOptions = {},
): ArchiveLocation {
  const agentDir = options.agentDir ?? getAgentDir();
  const homeDir = options.homeDir ?? homedir();
  const liveRoot = options.liveRoot ?? join(agentDir, "sessions");
  const validateOverlap = options.validateOverlap ?? true;
  if (raw === undefined) {
    const root = join(agentDir, "sessions-archive");
    if (validateOverlap) validateLocalRoot(root, liveRoot);
    return { kind: "local", root };
  }
  if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\u0000"))
    throw new ArchiveConfigError(
      "PI_SESSIONS_ARCHIVE_DIR must be a non-empty absolute path, ~/..., or rclone://<remote>/<directory>",
    );
  if (raw.startsWith("rclone://")) return parseRcloneLocation(raw);
  if (raw.startsWith("rclone:"))
    throw new ArchiveConfigError(
      "Archive rclone location must use rclone://<remote>/<directory>",
    );
  let root: string;
  if (raw === "~" || raw.startsWith("~/")) {
    root = resolve(join(homeDir, raw === "~" ? "" : raw.slice(2)));
  } else if (raw.startsWith("~")) {
    throw new ArchiveConfigError(
      "Home-relative archive path must start with ~/",
    );
  } else if (isAbsolute(raw)) {
    root = resolve(raw);
  } else {
    throw new ArchiveConfigError(
      "PI_SESSIONS_ARCHIVE_DIR must be an absolute path, ~/..., or rclone://<remote>/<directory>",
    );
  }
  validateLocalRoot(root, liveRoot, validateOverlap);
  return { kind: "local", root };
}

/** Resolve the archive location selected by the current environment. */
export function resolveArchiveLocation(
  options: ArchiveLocationOptions = {},
): ArchiveLocation {
  return parseArchiveLocation(process.env[ARCHIVE_DIR_ENV], options);
}

/** Resolve a local archive root or fail for remote/invalid configuration. */
export function localArchiveRoot(options: ArchiveLocationOptions = {}): string {
  const location = resolveArchiveLocation(options);
  if (location.kind !== "local")
    throw new ArchiveConfigError(
      "PI_SESSIONS_ARCHIVE_DIR selects an rclone remote and has no local archive path",
    );
  return location.root;
}

/** paths.ts seam: syntax/remote validation stays here; overlap stays in assertDistinctSessionRoots. */
export function archiveRootForPaths(): string {
  if (liveDiscovery.getStore())
    throw new ArchiveConfigError("No mounted archive in live-only discovery");
  return localArchiveRoot({ validateOverlap: false });
}

export interface LocalMovePair {
  source: string;
  target: string;
}

function nearestExistingAncestorDevice(path: string): number {
  let current = resolve(path);
  while (true) {
    try {
      return statSync(current).dev;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

/**
 * Compare every actual source device with each target's nearest existing
 * ancestor device before a local move writes anything. All sources and
 * targets in one session move must share a filesystem.
 */
export function assertLocalMoveSameDevice(
  pairs: readonly LocalMovePair[],
): void {
  if (pairs.length === 0) return;
  const sourceDevices: Array<[number, string]> = [];
  const targetDevices: Array<[number, string]> = [];
  const pairDevices: Array<[number, number, string, string]> = [];
  for (const pair of pairs) {
    const sourceDevice = lstatSync(pair.source).dev;
    const targetDevice = nearestExistingAncestorDevice(pair.target);
    sourceDevices.push([sourceDevice, pair.source]);
    targetDevices.push([targetDevice, pair.target]);
    pairDevices.push([sourceDevice, targetDevice, pair.source, pair.target]);
  }
  const devices = new Set<number>([
    ...sourceDevices.map(([device]) => device),
    ...targetDevices.map(([device]) => device),
  ]);
  if (devices.size <= 1) return;
  const mismatch = pairDevices.find(
    ([sourceDevice, targetDevice]) => sourceDevice !== targetDevice,
  );
  const [sourceDevice, sourcePath] = mismatch
    ? [mismatch[0], mismatch[2]]
    : sourceDevices[0]!;
  const [targetDevice, targetPath] = mismatch
    ? [mismatch[1], mismatch[3]]
    : targetDevices[0]!;
  throw new CrossDeviceArchiveError(
    `Cannot move session files across filesystems: source ${sourcePath} is on device ${sourceDevice}, target ${targetPath} resolves to device ${targetDevice}. ${CROSS_DEVICE_HINT}`,
  );
}

export function isExdev(error: unknown): boolean {
  if (error instanceof CrossDeviceArchiveError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "EXDEV"
  );
}

export function crossDeviceError(cause?: unknown): CrossDeviceArchiveError {
  if (cause instanceof CrossDeviceArchiveError) return cause;
  return new CrossDeviceArchiveError(
    `Cannot move session files across filesystems (EXDEV). ${CROSS_DEVICE_HINT}`,
    { cause },
  );
}

// Bind legacy synchronous path/twin helpers to the selected operation without
// mutating process.env or leaking the selection to concurrent pickers.
const liveDiscovery = new AsyncLocalStorage<boolean>();
export function withLiveDiscovery<T>(onlyLive: boolean, read: () => T): T {
  return liveDiscovery.run(onlyLive, read);
}
export function mountedArchiveRoot(): string | undefined {
  if (liveDiscovery.getStore()) return undefined;
  const location = resolveArchiveLocation({ validateOverlap: false });
  return location.kind === "local" ? location.root : undefined;
}

/** A configured alias and its effective target must both survive confirmation. */
export function localLibraryId(root: string): string {
  return `local:${JSON.stringify([root, resolvedProspective(root)])}`;
}

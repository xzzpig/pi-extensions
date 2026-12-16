import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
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
import {
  archiveRoot,
  sessionsRoot,
  sessionIdFromFile,
  underRoot,
} from "../paths.ts";
import { sameFile, twinInTree } from "./file-identity.ts";
import { isSessionName } from "./lite-session-info.ts";
import { readGuardedFd } from "./guarded-fd-read.ts";

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}
function physical(path: string, root: string): string {
  const result = realpathSync(path);
  if (!inside(root, result))
    throw new Error("Companion escapes its session tree");
  return result;
}
function entries(path: string, root: string): string[] {
  const real = physical(path, root);
  const before = statSync(real);
  if (!before.isDirectory())
    throw new Error("Companion directory is not a directory");
  const fd = openSync(
    real,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW |
      constants.O_DIRECTORY,
  );
  try {
    const after = fstatSync(fd);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      !inside(root, realpathSync(`/proc/self/fd/${fd}`))
    )
      throw new Error("Companion directory changed");
    return readdirSync(`/proc/self/fd/${fd}`);
  } finally {
    closeSync(fd);
  }
}
function managedSessionTarget(real: string, root: string): boolean {
  const parts = relative(root, real).split(sep);
  return parts.length === 2 && isSessionName(parts[1]!);
}
/** Parse the existing subagent companion metadata parent rule from raw bytes. */
export function parseMetadataParent(bytes: string | Buffer): string | undefined {
  try {
    const value: unknown = JSON.parse(
      typeof bytes === "string" ? bytes : bytes.toString("utf8"),
    );
    return value &&
      typeof value === "object" &&
      "parentSessionId" in value &&
      typeof value.parentSessionId === "string"
      ? value.parentSessionId
      : undefined;
  } catch {
    return undefined;
  }
}

function metadataParent(path: string, root: string): string | undefined {
  const real = physical(path, root);
  if (managedSessionTarget(real, root))
    throw new Error("Session cannot be companion metadata");
  const before = statSync(real);
  if (!before.isFile()) return undefined;
  if (before.nlink !== 1)
    throw new Error("Ambiguous companion metadata identity");
  const fd = openSync(
    real,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const after = fstatSync(fd);
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      !inside(root, realpathSync(`/proc/self/fd/${fd}`))
    )
      throw new Error("Companion metadata changed");
    const bytes = readGuardedFd(fd, root, path, true);
    return parseMetadataParent(bytes);
  } finally {
    closeSync(fd);
  }
}
function validate(path: string, root: string, seen: Set<string>): void {
  const real = physical(path, root);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) return;
  if (seen.has(real)) return;
  seen.add(real);
  for (const name of entries(path, root))
    validate(join(path, name), root, seen);
}
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function safeCompanionTargets(
  companions: readonly string[],
  from: string,
  to: string,
  root: string,
): boolean {
  return companions.every((path) => {
    const part = relative(from, path);
    if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
      return false;
    if (part.split(sep)[0] === ".pi-agent-browser-artifacts") {
      const container = join(to, ".pi-agent-browser-artifacts");
      try {
        if (lstatSync(container).isSymbolicLink()) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
    }
    return twinInTree(join(to, part), root).kind !== "unsafe";
  });
}

export function hasProtectedCompanion(
  companions: readonly string[],
  protect: readonly string[],
): boolean {
  if (protect.length === 0) return false;
  const protectedInodes = new Set<string>();
  for (const path of protect) {
    try {
      const stat = statSync(path);
      protectedInodes.add(`${stat.dev}:${stat.ino}`);
    } catch {
      /* Missing targets are checked lexically below. */
    }
  }
  const containsProtected = (
    path: string,
    root: string,
    seen: Set<string>,
  ): boolean => {
    const real = physical(path, root);
    const stat = lstatSync(path);
    const resolved = stat.isSymbolicLink() ? statSync(real) : stat;
    if (protectedInodes.has(`${resolved.dev}:${resolved.ino}`)) return true;
    if (stat.isSymbolicLink() || !stat.isDirectory() || seen.has(real))
      return false;
    seen.add(real);
    return entries(path, root).some((name) =>
      containsProtected(join(path, name), root, seen),
    );
  };
  return companions.some((companion) => {
    if (
      protect.some((protectedPath) => {
        if (sameFile(companion, protectedPath)) return true;
        try {
          return inside(realpathSync(companion), realpathSync(protectedPath));
        } catch {
          return inside(resolve(companion), resolve(protectedPath));
        }
      })
    )
      return true;
    try {
      const tree =
        underRoot(sessionsRoot(), companion) !== undefined
          ? sessionsRoot()
          : archiveRoot();
      return containsProtected(companion, realpathSync(tree), new Set());
    } catch {
      return true;
    }
  });
}

/** A companion may not encompass an independently discoverable session. */
function containsManagedSession(
  path: string,
  root: string,
  seen: Set<string>,
): boolean {
  const real = physical(path, root);
  if (managedSessionTarget(real, root) && statSync(real).isFile()) return true;
  if (seen.has(real) || !statSync(real).isDirectory()) return false;
  seen.add(real);
  return entries(real, root).some((name) =>
    containsManagedSession(join(real, name), root, seen),
  );
}

/** Discover and validate all companions before any session move or delete. */
export function safeCompanions(
  dir: string,
  file: string,
  tree: string,
): string[] | undefined {
  if (
    typeof constants.O_NOFOLLOW !== "number" ||
    typeof constants.O_NONBLOCK !== "number" ||
    typeof constants.O_DIRECTORY !== "number"
  )
    return undefined;
  try {
    const root = realpathSync(tree);
    physical(dir, root);
    const id = sessionIdFromFile(file);
    const stem = basename(file, ".jsonl");
    const safeComponent = (part: string) =>
      part !== "" && part !== "." && part !== "..";
    const candidates: string[] = [];
    if (
      safeComponent(stem) &&
      stem !== "subagent-artifacts" &&
      stem !== ".pi-agent-browser-artifacts"
    ) {
      const sessionDir = join(dir, stem);
      if (present(sessionDir) && statSync(sessionDir).isDirectory())
        candidates.push(sessionDir);
    }
    const artifacts = join(dir, "subagent-artifacts");
    if (safeComponent(id)) {
      const browserRoot = join(dir, ".pi-agent-browser-artifacts");
      const browser = join(browserRoot, id);
      if (present(browser)) {
        // A redirected container does not establish ownership of its child.
        if (lstatSync(browserRoot).isSymbolicLink()) return undefined;
        const target = physical(browser, root);
        // A same-tree alias can otherwise turn this supposedly owned path
        // into the shared run container or the read-only archive index.
        if (
          (present(artifacts) && inside(physical(artifacts, root), target)) ||
          sameFile(target, join(root, "index.json"))
        )
          return undefined;
        candidates.push(browser);
      }
    }
    if (safeComponent(id) && present(artifacts)) {
      const names = entries(artifacts, root);
      for (const name of names.filter((item) => item.endsWith("_meta.json"))) {
        if (metadataParent(join(artifacts, name), root) !== id) continue;
        const run = name.slice(0, -"_meta.json".length);
        for (const item of names)
          if (
            item.startsWith(run) &&
            /^_(?:input\.md|output\.md|meta\.json|transcript\.jsonl)$/.test(
              item.slice(run.length),
            )
          )
            candidates.push(join(artifacts, item));
      }
    }
    const seen = new Set<string>();
    for (const path of candidates) {
      validate(path, root, seen);
      if (containsManagedSession(path, root, new Set())) return undefined;
    }
    return [...new Set(candidates.map((path) => resolve(path)))];
  } catch {
    return undefined;
  }
}

export interface CompanionIdentity {
  dev: number;
  ino: number;
  parent: string;
}
/** Pin each lexical source and its physical parent before moving any JSONL. */
export function captureCompanionIdentities(
  paths: readonly string[],
): Map<string, CompanionIdentity> {
  return new Map(
    paths.map((path) => {
      const st = lstatSync(path);
      return [
        resolve(path),
        { dev: st.dev, ino: st.ino, parent: realpathSync(dirname(path)) },
      ];
    }),
  );
}
/** Recheck both paths immediately before rename; never follow a changed ancestor. */
function companionMoveStillSafe(
  source: string,
  from: string,
  to: string,
  targetRoot: string,
  approved: Map<string, CompanionIdentity>,
): boolean {
  try {
    const expected = approved.get(resolve(source));
    if (!expected) return false;
    const st = lstatSync(source);
    return (
      st.dev === expected.dev &&
      st.ino === expected.ino &&
      realpathSync(dirname(source)) === expected.parent &&
      safeCompanionTargets([source], from, to, targetRoot)
    );
  } catch {
    return false;
  }
}

/** Pin a directory to a verified in-tree fd; callers own the descriptor. */
function openCompanionDirectory(path: string, root: string): number {
  const rootPath = realpathSync(root),
    real = physical(path, rootPath),
    before = statSync(real);
  if (!before.isDirectory()) throw new Error("Not a companion directory");
  const fd = openSync(
    real,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW |
      constants.O_DIRECTORY,
  );
  try {
    const current = fstatSync(fd);
    if (
      !current.isDirectory() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      !inside(rootPath, realpathSync(`/proc/self/fd/${fd}`)) ||
      realpathSync(path) !== real
    )
      throw new Error("Companion directory changed");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Move only through pinned parent fds; target directories are created relative to pinned fds. */
export function moveCompanionSafely(
  source: string,
  from: string,
  to: string,
  sourceRoot: string,
  targetRoot: string,
  approved: Map<string, CompanionIdentity>,
): boolean {
  if (!companionMoveStillSafe(source, from, to, targetRoot, approved))
    return false;
  const part = relative(from, source),
    parts = part.split(sep),
    name = parts.pop();
  if (!name || parts.some((p) => p === ".." || p === "")) return false;
  let sourceFd: number | undefined, destFd: number | undefined;
  try {
    sourceFd = openCompanionDirectory(dirname(source), sourceRoot);
    destFd = openCompanionDirectory(to, targetRoot);
    for (const component of parts) {
      const next = `/proc/self/fd/${destFd}/${component}`;
      try {
        mkdirSync(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const nextFd = openCompanionDirectory(next, targetRoot);
      closeSync(destFd);
      destFd = nextFd;
    }
    const sourcePath = `/proc/self/fd/${sourceFd}/${name}`,
      destPath = `/proc/self/fd/${destFd}/${name}`;
    const expected = approved.get(resolve(source)),
      sourceStat = lstatSync(sourcePath);
    if (
      !expected ||
      sourceStat.dev !== expected.dev ||
      sourceStat.ino !== expected.ino ||
      realpathSync(`/proc/self/fd/${sourceFd}`) !== expected.parent ||
      !inside(
        realpathSync(sourceRoot),
        realpathSync(`/proc/self/fd/${sourceFd}`),
      ) ||
      !inside(
        realpathSync(targetRoot),
        realpathSync(`/proc/self/fd/${destFd}`),
      ) ||
      !companionMoveStillSafe(source, from, to, targetRoot, approved)
    )
      return false;
    try {
      lstatSync(destPath);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    renameSync(sourcePath, destPath);
    return true;
  } finally {
    if (sourceFd !== undefined) closeSync(sourceFd);
    if (destFd !== undefined) closeSync(destFd);
  }
}

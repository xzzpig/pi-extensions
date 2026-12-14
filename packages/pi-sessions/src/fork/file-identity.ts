import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface FileIdentity {
  path: string;
  realPath: string;
  dev: number;
  ino: number;
}

export type TreePath =
  | { kind: "inside"; path: string; realPath: string }
  | { kind: "missing"; path: string; realPath: string }
  | { kind: "unsafe"; path: string };

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Resolve a prospective path without treating a dangling symlink as missing. */
function prospectiveRealPath(path: string): string {
  let cursor = resolve(path);
  const suffix: string[] = [];
  while (true) {
    try {
      return join(realpathSync(cursor), ...suffix.reverse());
    } catch (error) {
      if (!missing(error)) throw error;
      try {
        lstatSync(cursor);
        throw new Error(`Dangling symlink: ${cursor}`);
      } catch (statError) {
        if (!missing(statError)) throw statError;
      }
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      suffix.push(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cursor = parent;
    }
  }
}

function contained(root: string, path: string): boolean {
  const part = relative(root, path);
  return (
    part === "" ||
    (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`))
  );
}

export function fileIdentity(path: string): FileIdentity | undefined {
  try {
    const stat = statSync(path);
    return {
      path: resolve(path),
      realPath: realpathSync(path),
      dev: stat.dev,
      ino: stat.ino,
    };
  } catch {
    return undefined;
  }
}

export function regularSession(path: string, root: string): boolean {
  if (twinInTree(path, root).kind !== "inside") return false;
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function matchesIdentity(
  path: string,
  expected: Pick<FileIdentity, "realPath" | "dev" | "ino"> | undefined,
): boolean {
  if (!expected) return false;
  const current = fileIdentity(path);
  return (
    current !== undefined &&
    current.realPath === expected.realPath &&
    current.dev === expected.dev &&
    current.ino === expected.ino
  );
}

export function sameFile(a: string, b: string): boolean {
  const left = fileIdentity(a);
  const right = fileIdentity(b);
  if (left && right) return left.dev === right.dev && left.ino === right.ino;
  return resolve(a) === resolve(b);
}

export function sameProspectiveFile(a: string, b: string): boolean {
  try {
    return prospectiveRealPath(a) === prospectiveRealPath(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/** Mutation eligibility: symlink files and paths escaping the expected root are unsafe. */
export function twinInTree(path: string, root: string): TreePath {
  const absolute = resolve(path);
  try {
    const rootPath = prospectiveRealPath(root);
    const actual = prospectiveRealPath(absolute);
    if (!contained(rootPath, actual)) return { kind: "unsafe", path: absolute };
    try {
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) return { kind: "unsafe", path: absolute };
      return { kind: "inside", path: absolute, realPath: actual };
    } catch (error) {
      if (missing(error))
        return { kind: "missing", path: absolute, realPath: actual };
      throw error;
    }
  } catch {
    return { kind: "unsafe", path: absolute };
  }
}

/** A destination slug cannot itself be a symlink, even when it points within the tree. */
export function safeJoinTarget(
  directory: string,
  name: string,
  root: string,
): TreePath {
  const path = resolve(directory, name);
  if (dirname(path) !== resolve(directory)) return { kind: "unsafe", path };
  try {
    if (lstatSync(directory).isSymbolicLink()) return { kind: "unsafe", path };
  } catch (error) {
    if (!missing(error)) return { kind: "unsafe", path };
  }
  return twinInTree(path, root);
}

/** Translate an SDK canonical pathname back into its verified managed-tree name. */
export function managedSessionPath(
  path: string,
  root: string,
): string | undefined {
  const absolute = resolve(path),
    logicalRoot = resolve(root);
  if (contained(logicalRoot, absolute)) return absolute;
  try {
    const physicalRoot = realpathSync(root),
      physical = realpathSync(path);
    const part = relative(physicalRoot, physical);
    if (
      !part ||
      isAbsolute(part) ||
      part === ".." ||
      part.startsWith(`..${sep}`)
    )
      return undefined;
    const logical = join(logicalRoot, part);
    return regularSession(logical, logicalRoot) && sameFile(logical, absolute)
      ? logical
      : undefined;
  } catch {
    return undefined;
  }
}

/** Map an existing or missing path under a verified physical root back to its managed name. */
export function managedProspectivePath(
  path: string,
  root: string,
): string | undefined {
  try {
    const physicalRoot = realpathSync(root),
      absolute = resolve(path);
    if (!contained(physicalRoot, absolute)) return undefined;
    const physical = prospectiveRealPath(absolute);
    if (!contained(physicalRoot, physical)) return undefined;
    const part = relative(physicalRoot, physical);
    return part ? join(resolve(root), part) : undefined;
  } catch {
    return undefined;
  }
}

import { existsSync, lstatSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { sessionsRoot, twinPaths, underRoot } from "../paths.ts";
import {
  managedProspectivePath,
  regularSession,
  sameFile,
  sameProspectiveFile,
  twinInTree,
} from "./file-identity.ts";
import { hasSessionHeader, type RawId } from "./lite-session-info.ts";
import { readSidecar } from "./archive-sidecar.ts";
import { resolveArchiveLocation } from "./storage/config.ts";
import {
  localManagedRoots,
  parseRelativeParentKey,
  resolveRelativeParent,
  type LocalManagedTree,
  type ParentCandidateDescriptor,
} from "./relative-parent.ts";

export {
  isExactManagedParentReference,
  parseRelativeParentKey,
  readOnlyManagedSessionPath,
  resolveRelativeParent,
  type LocalManagedRoot,
  type LocalManagedTree,
  type ParentCandidateDescriptor,
  type RelativeParentKey,
  type RelativeParentResolution,
} from "./relative-parent.ts";

interface LocalRootInfo {
  root: string;
  tree: LocalManagedTree;
}

function localArchiveRoot(): string | undefined {
  return localManagedRoots().find((entry) => entry.tree === "archive")?.root;
}

function localRootForPath(
  file: string,
  requireLexical = true,
): LocalRootInfo | undefined {
  const live = sessionsRoot();
  if (underRoot(live, file) !== undefined)
    return { root: live, tree: "live" };
  const archive = localArchiveRoot();
  if (archive !== undefined && underRoot(archive, file) !== undefined)
    return { root: archive, tree: "archive" };
  if (requireLexical) return undefined;
  const liveManaged = managedProspectivePath(file, live);
  if (liveManaged !== undefined) return { root: live, tree: "live" };
  if (archive !== undefined && managedProspectivePath(file, archive) !== undefined)
    return { root: archive, tree: "archive" };
  return undefined;
}

function safeTwinPaths(file: string): string[] {
  try {
    return twinPaths(file);
  } catch {
    return [resolve(file)];
  }
}

function identityOf(
  file: string,
  root: string,
  tree: LocalManagedTree,
): { kind: "session"; id: RawId } | { kind: "unknown" } {
  if (tree === "archive") {
    const sidecar = readSidecar(file);
    if (sidecar) {
      if (!sidecar.idPresent) return { kind: "session", id: undefined };
      return {
        kind: "session",
        id: sidecar.idNegativeZero ? -0 : sidecar.id,
      };
    }
  }
  const header = hasSessionHeader(file, root);
  return header.kind === "session" ? header : { kind: "unknown" };
}

/** Physical and lexical paths for the same session, rejecting unrelated existing twins. */
export function parentCandidatePaths(file: string): string[] {
  let target = file;
  let sourceRoot: LocalRootInfo | undefined = localRootForPath(target);
  if (!sourceRoot) {
    const live = sessionsRoot();
    const archive = localArchiveRoot();
    const liveManaged = managedProspectivePath(target, live);
    const archiveManaged =
      archive === undefined ? undefined : managedProspectivePath(target, archive);
    if (liveManaged) {
      target = liveManaged;
      sourceRoot = { root: live, tree: "live" };
    } else if (archiveManaged && archive !== undefined) {
      target = archiveManaged;
      sourceRoot = { root: archive, tree: "archive" };
    } else return [resolve(target)];
  }
  const sourcePath = twinInTree(target, sourceRoot.root);
  if (sourcePath.kind === "unsafe") return [];
  const source = identityOf(target, sourceRoot.root, sourceRoot.tree);
  const candidates = new Set(safeTwinPaths(target));
  try {
    const part = relative(realpathSync(sourceRoot.root), sourcePath.realPath);
    if (
      part &&
      !isAbsolute(part) &&
      part !== ".." &&
      !part.startsWith(`..${sep}`)
    ) {
      for (const path of safeTwinPaths(join(sourceRoot.root, part)))
        candidates.add(path);
    }
  } catch {
    /* A missing source root has no physical alias to expand. */
  }
  try {
    for (const path of safeTwinPaths(realpathSync(target))) candidates.add(path);
  } catch {
    try {
      for (const path of safeTwinPaths(
        join(realpathSync(dirname(target)), basename(target)),
      ))
        candidates.add(path);
    } catch {
      /* recorded directory may be missing */
    }
  }
  const paths: string[] = [];
  for (const candidate of candidates) {
    const tree = localRootForPath(candidate);
    if (!tree) continue;
    const checked = twinInTree(candidate, tree.root);
    if (checked.kind === "unsafe") continue;
    if (
      tree.root !== sourceRoot.root &&
      checked.kind === "inside" &&
      existsSync(target)
    ) {
      const other = identityOf(candidate, tree.root, tree.tree);
      if (
        source.kind !== "session" ||
        other.kind !== "session" ||
        !source.id ||
        !other.id ||
        source.id !== other.id
      )
        continue;
    }
    paths.push(resolve(candidate));
  }
  return paths;
}

function isLocalManagedReference(file: string): boolean {
  const live = sessionsRoot();
  if (underRoot(live, file) !== undefined) return true;
  const archive = localArchiveRoot();
  if (archive !== undefined && underRoot(archive, file) !== undefined)
    return true;
  if (managedProspectivePath(file, live) !== undefined) return true;
  return (
    archive !== undefined &&
    managedProspectivePath(file, archive) !== undefined
  );
}

/** Existing local/managed resolution, including recorded external paths. */
function remoteIdentifier(file: string): boolean {
  return /^[A-Za-z0-9_.-]+:/.test(file);
}

function directParentPath(file: string): string | undefined {
  if (remoteIdentifier(file)) return undefined;
  try {
    lstatSync(file);
    const live = sessionsRoot();
    if (underRoot(live, file) !== undefined) return resolve(file);
    const archive = localArchiveRoot();
    if (archive !== undefined && underRoot(archive, file) !== undefined)
      return resolve(file);
    return (
      managedProspectivePath(file, live) ??
      (archive === undefined
        ? undefined
        : managedProspectivePath(file, archive)) ??
      resolve(file)
    );
  } catch {
    /* try candidates */
  }
  return parentCandidatePaths(file).find((candidate) => {
    try {
      lstatSync(candidate);
      return true;
    } catch {
      return false;
    }
  });
}

export interface ParentReferenceOptions {
  candidates?: readonly ParentCandidateDescriptor[];
  includeLocalRoots?: boolean;
  allowExternalFallback?: boolean;
  excludePaths?: readonly string[];
  headerCache?: Map<string, ReturnType<typeof hasSessionHeader>>;
}

export interface ParentReferenceResolution {
  status: "direct" | "matched" | "ambiguous" | "none";
  path?: string;
}

/** A path shaped like another agent root's managed session layout. */
function foreignManagedReference(file: string): boolean {
  if (parseRelativeParentKey(file) === undefined) return false;
  const parts = file.replace(/\\/g, "/").split("/");
  const container = parts[parts.length - 3];
  return container === "sessions" || container === "sessions-archive";
}

/**
 * Resolve a recorded parent reference for display and planning.
 *
 * Existing local managed paths and locally existing external paths keep their
 * direct behavior. References with a different absolute prefix (another agent
 * root or remote layout) are matched only through an exact unique
 * `<cwd-slug>/<filename>` key against current managed candidates; an ambiguous
 * key is never linked and never falls back to probing an external path.
 */
export function resolveParentReference(
  file: unknown,
  options: ParentReferenceOptions = {},
): ParentReferenceResolution {
  if (typeof file !== "string" || file === "") return { status: "none" };
  if (remoteIdentifier(file)) {
    const relative = resolveRelativeParent(file, {
      candidates: options.candidates,
      includeLocalRoots: options.includeLocalRoots ?? true,
      excludePaths: options.excludePaths,
      headerCache: options.headerCache,
    });
    if (relative.status === "matched")
      return relative.path === undefined
        ? { status: "none" }
        : { status: "matched", path: relative.path };
    if (relative.status === "ambiguous") return { status: "ambiguous" };
    return { status: "none" };
  }
  if (isLocalManagedReference(file)) {
    const path = directParentPath(file);
    if (path !== undefined) return { status: "direct", path };
    let remoteArchive = false;
    try {
      remoteArchive = resolveArchiveLocation({
        validateOverlap: false,
      }).kind === "rclone";
    } catch {
      /* A broken archive configuration has no remote candidates. */
    }
    if (remoteArchive && underRoot(sessionsRoot(), file) !== undefined) {
      const relative = resolveRelativeParent(file, {
        candidates: options.candidates,
        includeLocalRoots: options.includeLocalRoots ?? true,
        excludePaths: options.excludePaths,
        headerCache: options.headerCache,
      });
      if (relative.status !== "none") return relative;
    }
    return { status: "none" };
  }
  if (!foreignManagedReference(file)) {
    const direct = directParentPath(file);
    if (direct !== undefined) return { status: "direct", path: direct };
  }
  const relative = resolveRelativeParent(file, {
    candidates: options.candidates,
    includeLocalRoots: options.includeLocalRoots ?? true,
    excludePaths: options.excludePaths,
    headerCache: options.headerCache,
  });
  if (relative.status === "matched")
    return relative.path === undefined
      ? { status: "none" }
      : { status: "matched", path: relative.path };
  if (relative.status === "ambiguous") return { status: "ambiguous" };
  if (
    options.allowExternalFallback === false ||
    foreignManagedReference(file)
  )
    return { status: "none" };
  const fallback = directParentPath(file);
  return fallback === undefined
    ? { status: "none" }
    : { status: "direct", path: fallback };
}

/** Resolve in-tree directory aliases while retaining the candidate twin identity checks. */
export function matchesParentCandidate(
  parent: string,
  candidates: ReadonlySet<string>,
  onAmbiguous?: () => void,
): boolean {
  if (remoteIdentifier(parent))
    return matchesRelativeParentCandidate(parent, candidates, onAmbiguous);
  if (candidates.has(resolve(parent))) return true;
  let mapped = parent;
  let tree = localRootForPath(parent, false);
  if (tree && underRoot(tree.root, parent) === undefined) {
    try {
      if (lstatSync(parent).isSymbolicLink()) return false;
    } catch {
      /* Missing physical aliases can still map prospectively into their tree. */
    }
    mapped = managedProspectivePath(parent, tree.root) ?? parent;
  }
  if (!tree) {
    const live = sessionsRoot();
    const archive = localArchiveRoot();
    const liveManaged = managedProspectivePath(parent, live);
    const archiveManaged =
      archive === undefined ? undefined : managedProspectivePath(parent, archive);
    if (liveManaged) {
      mapped = liveManaged;
      tree = { root: live, tree: "live" };
    } else if (archiveManaged && archive !== undefined) {
      mapped = archiveManaged;
      tree = { root: archive, tree: "archive" };
    } else {
      if (foreignManagedReference(parent))
        return matchesRelativeParentCandidate(parent, candidates, onAmbiguous);
      try {
        lstatSync(parent);
        return false;
      } catch {
        return matchesRelativeParentCandidate(parent, candidates, onAmbiguous);
      }
    }
  }
  if (candidates.has(resolve(mapped))) return true;
  const checked = twinInTree(mapped, tree.root);
  if (checked.kind === "unsafe") return false;
  if (checked.kind === "missing") {
    const key = parseRelativeParentKey(parent)?.key;
    const managedPart = underRoot(tree.root, mapped);
    if (
      key === undefined ||
      managedPart === undefined ||
      managedPart.split("/").length !== 2 ||
      managedPart !== key
    )
      return false;
  }
  const direct = [...candidates].some((candidate) =>
    checked.kind === "missing"
      ? sameProspectiveFile(mapped, candidate)
      : sameFile(mapped, candidate),
  );
  if (checked.kind === "inside") return direct;
  return direct || matchesRelativeParentCandidate(parent, candidates, onAmbiguous);
}

/** True when a protected path names this descendant through the same managed relative key. */
export function matchesManagedRelativeKey(
  file: string,
  reference: string,
): boolean {
  const parsed = parseRelativeParentKey(reference);
  if (!parsed || parseRelativeParentKey(file)?.key !== parsed.key)
    return false;
  const remote = remoteIdentifier(file);
  const resolution = resolveRelativeParent(reference, {
    candidates: [
      {
        path: remote ? file : resolve(file),
        key: parsed.key,
        preference: -1,
        remote,
      },
    ],
    includeLocalRoots: true,
  });
  if (resolution.status !== "matched" || resolution.path === undefined)
    return false;
  if (remote || remoteIdentifier(resolution.path))
    return remote && remoteIdentifier(resolution.path) && file === resolution.path;
  return sameFile(file, resolution.path) || sameProspectiveFile(file, resolution.path);
}

function matchesRelativeParentCandidate(
  parent: string,
  candidates: ReadonlySet<string>,
  onAmbiguous?: () => void,
): boolean {
  const parsed = parseRelativeParentKey(parent);
  if (!parsed) return false;
  const descriptors: ParentCandidateDescriptor[] = [];
  for (const candidate of candidates) {
    if (parseRelativeParentKey(candidate)?.key !== parsed.key) continue;
    const managed = localRootForPath(candidate);
    if (!managed || !regularSession(candidate, managed.root)) continue;
    descriptors.push({
      path: resolve(candidate),
      key: parsed.key,
      localRoot: managed.root,
      localTree: managed.tree,
      preference: managed.tree === "live" ? 0 : 1,
    });
  }
  if (descriptors.length === 0) return false;
  const resolution = resolveRelativeParent(parent, {
    candidates: descriptors,
    includeLocalRoots: true,
  });
  if (resolution.status === "ambiguous") onAmbiguous?.();
  return resolution.status === "matched";
}

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { sessionsRoot, underRoot } from "../paths.ts";
import { readSidecar } from "./archive-sidecar.ts";
import { sameFile, sameProspectiveFile } from "./file-identity.ts";
import {
  hasSessionHeader,
  isSessionName,
  type RawId,
} from "./lite-session-info.ts";
import { mountedArchiveRoot } from "./storage/config.ts";

/**
 * Relative identity of a recorded parent reference.
 *
 * A session header may point at a parent from another agent root or another
 * device. The managed layout is always `<cwd-slug>/<filename>`, so those two
 * trailing path segments are the only portable part of the reference. We never
 * infer a relation from just a filename or session id.
 */
export interface RelativeParentKey {
  slug: string;
  filename: string;
  key: string;
}

function safeSegment(value: string): boolean {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !/\p{Cc}/u.test(value)
  );
}

/** Extract the last two path segments of a parent reference as `<slug>/<filename>`. */
export function parseRelativeParentKey(
  value: unknown,
): RelativeParentKey | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const normalized = value.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (parts.length < 2) return undefined;
  const filename = parts[parts.length - 1]!;
  const slug = parts[parts.length - 2]!;
  if (!safeSegment(slug) || !safeSegment(filename) || !isSessionName(filename))
    return undefined;
  return { slug, filename, key: `${slug}/${filename}` };
}

export type LocalManagedTree = "live" | "archive";

export interface LocalManagedRoot {
  root: string;
  tree: LocalManagedTree;
}

/**
 * Local roots that can contain managed session candidates. In remote archive
 * mode only the live root is local; invalid archive configuration contributes
 * no local archive candidate instead of throwing while resolving relations.
 */
export function localManagedRoots(): LocalManagedRoot[] {
  const roots: LocalManagedRoot[] = [{ root: sessionsRoot(), tree: "live" }];
  try {
    const mounted = mountedArchiveRoot();
    if (mounted !== undefined) roots.push({ root: mounted, tree: "archive" });
  } catch {
    /* No usable local archive root; live candidates still apply. */
  }
  return roots;
}

/** A read-only session candidate may be a file alias, but only inside its managed tree. */
export function readOnlyManagedSessionPath(
  path: string,
  root: string,
): boolean {
  if (underRoot(root, path) === undefined) return false;
  try {
    const rootPath = realpathSync(root);
    const target = realpathSync(path);
    const part = relative(rootPath, target);
    return (
      statSync(target).isFile() &&
      part !== ".." &&
      !part.startsWith(`..${sep}`) &&
      !isAbsolute(part)
    );
  } catch {
    return false;
  }
}

/**
 * Keep native managed references bound to their actual relative location.
 * Foreign and remote references still use their portable final two segments.
 */
export function isExactManagedParentReference(path: string): boolean {
  if (remoteIdentifier(path) || !isAbsolute(path)) return true;
  const parsed = parseRelativeParentKey(path);
  if (!parsed) return false;
  for (const { root } of localManagedRoots()) {
    const part = underRoot(root, path);
    if (part === undefined) continue;
    return part.split("/").length === 2 && part === parsed.key;
  }
  return true;
}

export interface ParentCandidateDescriptor {
  /** Managed path or remote archive path. */
  path: string;
  /** Exact relative key when known from a layout; otherwise derived from path. */
  key?: string;
  /** Session raw id when known. */
  id?: RawId;
  /** True when this path is an rclone identifier, not a local filesystem path. */
  remote?: boolean;
  /** True when `id` is authoritative even if missing/null. */
  idKnown?: boolean;
  kind?: "session" | "unknown";
  /** Lower values win when several paths represent the same logical session. */
  preference?: number;
  localRoot?: string;
  localTree?: LocalManagedTree;
}

export interface RelativeParentResolution {
  status: "matched" | "ambiguous" | "none";
  key?: string;
  path?: string;
  candidates?: string[];
}

interface CandidateIdentity {
  kind: "session" | "unknown";
  id?: RawId;
}

function remoteIdentifier(path: string): boolean {
  return /^[A-Za-z0-9_.-]+:/.test(path);
}

function isRemoteCandidate(candidate: ParentCandidateDescriptor): boolean {
  return candidate.remote ?? remoteIdentifier(candidate.path);
}

function identityFor(
  path: string,
  root: string,
  tree: LocalManagedTree,
  headerCache?: Map<string, ReturnType<typeof hasSessionHeader>>,
): CandidateIdentity {
  if (tree === "archive") {
    const sidecar = readSidecar(path);
    if (sidecar)
      return {
        kind: "session",
        id: !sidecar.idPresent
          ? undefined
          : sidecar.idNegativeZero
            ? -0
            : sidecar.id,
      };
  }
  const key = resolve(path);
  let header = headerCache?.get(path) ?? headerCache?.get(key);
  if (!header) {
    header = hasSessionHeader(path, root);
    headerCache?.set(path, header);
    headerCache?.set(key, header);
  }
  return header.kind === "session"
    ? { kind: "session", id: header.id }
    : { kind: "unknown" };
}

function candidateIdentity(
  candidate: ParentCandidateDescriptor,
  cache: Map<ParentCandidateDescriptor, CandidateIdentity>,
  headerCache?: Map<string, ReturnType<typeof hasSessionHeader>>,
): CandidateIdentity {
  const cached = cache.get(candidate);
  if (cached) return cached;
  let identity: CandidateIdentity;
  if (candidate.idKnown)
    identity = {
      kind: candidate.kind ?? "session",
      id: candidate.id,
    };
  else if (
    !isRemoteCandidate(candidate) &&
    candidate.localRoot &&
    candidate.localTree
  )
    identity = identityFor(
      candidate.path,
      candidate.localRoot,
      candidate.localTree,
      headerCache,
    );
  else identity = { kind: "unknown" };
  cache.set(candidate, identity);
  return identity;
}

function sameLogicalCandidate(
  left: ParentCandidateDescriptor,
  right: ParentCandidateDescriptor,
  cache: Map<ParentCandidateDescriptor, CandidateIdentity>,
  headerCache?: Map<string, ReturnType<typeof hasSessionHeader>>,
): boolean {
  const leftRemote = isRemoteCandidate(left);
  const rightRemote = isRemoteCandidate(right);
  if (leftRemote || rightRemote) {
    const a = candidateIdentity(left, cache, headerCache);
    const b = candidateIdentity(right, cache, headerCache);
    return (
      a.kind === "session" &&
      b.kind === "session" &&
      Boolean(a.id) &&
      a.id === b.id
    );
  }
  if (left.path === right.path) return true;
  if (resolve(left.path) === resolve(right.path)) return true;
  if (sameFile(left.path, right.path)) return true;
  if (sameProspectiveFile(left.path, right.path)) return true;
  const a = candidateIdentity(left, cache, headerCache);
  const b = candidateIdentity(right, cache, headerCache);
  return (
    a.kind === "session" &&
    b.kind === "session" &&
    Boolean(a.id) &&
    a.id === b.id
  );
}

function lexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sameExcludedPath(
  candidate: ParentCandidateDescriptor,
  excludedLocal: ReadonlySet<string>,
  excludedRemote: ReadonlySet<string>,
): boolean {
  if (isRemoteCandidate(candidate)) return excludedRemote.has(candidate.path);
  return (
    excludedLocal.has(candidate.path) ||
    excludedLocal.has(resolve(candidate.path))
  );
}

/**
 * Resolve a parent reference against the currently managed candidates.
 *
 * Only an exact `<cwd-slug>/<filename>` match is considered. Candidates that
 * represent the same session (the live/archive twin pair with the same id or
 * physical file) collapse into one logical candidate; two distinct managed
 * sessions with the same relative key are ambiguous and never linked.
 */
export function resolveRelativeParent(
  parentPath: unknown,
  options: {
    candidates?: readonly ParentCandidateDescriptor[];
    includeLocalRoots?: boolean | "live";
    excludePaths?: readonly string[];
    headerCache?: Map<string, ReturnType<typeof hasSessionHeader>>;
  } = {},
): RelativeParentResolution {
  const parsed = parseRelativeParentKey(parentPath);
  if (!parsed) return { status: "none" };
  if (!isExactManagedParentReference(String(parentPath)))
    return { status: "none", key: parsed.key };
  const excludedLocal = new Set<string>();
  const excludedRemote = new Set<string>();
  for (const path of options.excludePaths ?? []) {
    if (remoteIdentifier(path)) excludedRemote.add(path);
    else {
      excludedLocal.add(path);
      excludedLocal.add(resolve(path));
    }
  }
  const descriptors: ParentCandidateDescriptor[] = [];
  const seenPaths = new Set<string>();
  const add = (candidate: ParentCandidateDescriptor): void => {
    if (sameExcludedPath(candidate, excludedLocal, excludedRemote)) return;
    const remote = isRemoteCandidate(candidate);
    const dedupe = remote
      ? `remote\0${candidate.path}`
      : `local\0${candidate.path}\0${resolve(candidate.path)}`;
    if (seenPaths.has(dedupe)) return;
    seenPaths.add(dedupe);
    descriptors.push(candidate);
  };
  for (const candidate of options.candidates ?? []) {
    const key = candidate.key ?? parseRelativeParentKey(candidate.path)?.key;
    if (key !== parsed.key) continue;
    add(candidate);
  }
  if (options.includeLocalRoots !== false) {
    for (const [index, { root, tree }] of localManagedRoots().entries()) {
      if (options.includeLocalRoots === "live" && tree !== "live") continue;
      const path = resolve(root, parsed.slug, parsed.filename);
      if (underRoot(root, path) !== parsed.key) continue;
      if (!readOnlyManagedSessionPath(path, root)) continue;
      add({
        path,
        key: parsed.key,
        preference: 1_000_000 + index,
        localRoot: root,
        localTree: tree,
      });
    }
  }
  if (descriptors.length === 0) return { status: "none", key: parsed.key };
  const cache = new Map<ParentCandidateDescriptor, CandidateIdentity>();
  const groups: ParentCandidateDescriptor[][] = [];
  for (const candidate of descriptors) {
    const group = groups.find((existing) =>
      existing.some((member) =>
        sameLogicalCandidate(candidate, member, cache, options.headerCache),
      ),
    );
    if (group) group.push(candidate);
    else groups.push([candidate]);
  }
  if (groups.length > 1)
    return {
      status: "ambiguous",
      key: parsed.key,
      candidates: descriptors.map((candidate) => candidate.path).sort(lexical),
    };
  const group = groups[0]!;
  group.sort(
    (a, b) =>
      (a.preference ?? Number.MAX_SAFE_INTEGER) -
        (b.preference ?? Number.MAX_SAFE_INTEGER) || lexical(a.path, b.path),
  );
  return {
    status: "matched",
    key: parsed.key,
    path: group[0]!.path,
    candidates: group.map((candidate) => candidate.path).sort(lexical),
  };
}

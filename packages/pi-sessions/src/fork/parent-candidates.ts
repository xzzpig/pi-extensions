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
import {
  archiveRoot,
  isArchived,
  sessionsRoot,
  twinPaths,
  underRoot,
} from "../paths.ts";
import {
  managedProspectivePath,
  sameFile,
  sameProspectiveFile,
  twinInTree,
} from "./file-identity.ts";
import { hasSessionHeader, type RawId } from "./lite-session-info.ts";
import { readSidecar } from "./archive-sidecar.ts";

function identityOf(
  file: string,
  tree: string,
): { kind: "session"; id: RawId } | { kind: "unknown" } {
  if (tree === archiveRoot()) {
    const sidecar = readSidecar(file);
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
  const header = hasSessionHeader(file, tree);
  return header.kind === "session" ? header : { kind: "unknown" };
}

/** Physical and lexical paths for the same session, rejecting unrelated existing twins. */
export function parentCandidatePaths(file: string): string[] {
  let sourceRoot = isArchived(file) ? archiveRoot() : sessionsRoot();
  if (underRoot(sourceRoot, file) === undefined) {
    const live = managedProspectivePath(file, sessionsRoot());
    const archive = managedProspectivePath(file, archiveRoot());
    if (live) {
      file = live;
      sourceRoot = sessionsRoot();
    } else if (archive) {
      file = archive;
      sourceRoot = archiveRoot();
    } else return [resolve(file)];
  }
  const sourcePath = twinInTree(file, sourceRoot);
  if (sourcePath.kind === "unsafe") return [];
  const source = identityOf(file, sourceRoot);
  const candidates = new Set(twinPaths(file));
  try {
    const part = relative(realpathSync(sourceRoot), sourcePath.realPath);
    if (
      part &&
      !isAbsolute(part) &&
      part !== ".." &&
      !part.startsWith(`..${sep}`)
    ) {
      for (const path of twinPaths(join(sourceRoot, part)))
        candidates.add(path);
    }
  } catch {
    /* A missing source root has no physical alias to expand. */
  }
  try {
    for (const path of twinPaths(realpathSync(file))) candidates.add(path);
  } catch {
    try {
      for (const path of twinPaths(
        join(realpathSync(dirname(file)), basename(file)),
      ))
        candidates.add(path);
    } catch {
      /* recorded directory may be missing */
    }
  }
  const paths: string[] = [];
  for (const candidate of candidates) {
    const tree = isArchived(candidate) ? archiveRoot() : sessionsRoot();
    const checked = twinInTree(candidate, tree);
    if (checked.kind === "unsafe") continue;
    if (tree !== sourceRoot && checked.kind === "inside" && existsSync(file)) {
      const other = identityOf(candidate, tree);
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

/** relationOf selects the recorded path on disk before considering its twin. */
export function authoritativeParentPath(file: string): string | undefined {
  try {
    lstatSync(file);
    if (
      underRoot(sessionsRoot(), file) !== undefined ||
      underRoot(archiveRoot(), file) !== undefined
    )
      return resolve(file);
    return (
      managedProspectivePath(file, sessionsRoot()) ??
      managedProspectivePath(file, archiveRoot()) ??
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

/** Resolve in-tree directory aliases while retaining the candidate twin identity checks. */
export function matchesParentCandidate(
  parent: string,
  candidates: ReadonlySet<string>,
): boolean {
  if (candidates.has(resolve(parent))) return true;
  let tree = isArchived(parent) ? archiveRoot() : sessionsRoot();
  if (underRoot(tree, parent) === undefined) {
    const live = managedProspectivePath(parent, sessionsRoot());
    const archive = managedProspectivePath(parent, archiveRoot());
    if (live) {
      parent = live;
      tree = sessionsRoot();
    } else if (archive) {
      parent = archive;
      tree = archiveRoot();
    } else return false;
  }
  if (candidates.has(resolve(parent))) return true;
  const checked = twinInTree(parent, tree);
  if (checked.kind === "unsafe") return false;
  return [...candidates].some((candidate) =>
    checked.kind === "missing"
      ? sameProspectiveFile(parent, candidate)
      : sameFile(parent, candidate),
  );
}

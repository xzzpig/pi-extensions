import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { descendantFiles, movableFiles, protectedKeys } from "../archive.ts";
import { archiveRoot, isArchived, sessionsRoot } from "../paths.ts";
import { hasProtectedCompanion, safeCompanions } from "./companions.ts";
import {
  fileIdentity,
  matchesIdentity,
  regularSession,
  sameFile,
  type FileIdentity,
} from "./file-identity.ts";
import { physicalTwinCandidates } from "./physical-twins.ts";
import { assertDistinctSessionRoots } from "./session-catalog.ts";
import { hostCapabilities } from "./host-capabilities.ts";
import { isSessionName } from "./lite-session-info.ts";
import { preflightMoveCandidate } from "./move-preflight.ts";

export type OperationKind = "archive" | "restore" | "delete";
export type SubtreePlan =
  | { kind: "ok"; sessions: number; twins: number; paths: string[] }
  | {
      kind: "refused";
      reason: "current" | "protected" | "live-exists" | "invalid-destination";
    }
  | { kind: "deferred" };
const refused = (
  reason: "current" | "protected" | "live-exists" | "invalid-destination",
): SubtreePlan => ({ kind: "refused", reason });

/** Disk-derived confirmation using the same discovery and companion guards as execution. */
export function planSubtree(
  recordPath: string,
  kind: OperationKind,
  protect: readonly string[] = [],
  currentSessionPath?: string,
  publishedIdentity?: Pick<FileIdentity, "realPath" | "dev" | "ino">,
): SubtreePlan {
  try {
    if (!hostCapabilities().jsonl) return refused("invalid-destination");
    assertDistinctSessionRoots();
    const file = resolve(recordPath),
      archived = isArchived(file),
      tree = archived ? archiveRoot() : sessionsRoot();
    if (
      !isSessionName(basename(file)) ||
      !regularSession(file, tree) ||
      (kind === "archive" && archived) ||
      (kind === "restore" && !archived)
    )
      return refused("invalid-destination");
    const identity = publishedIdentity ?? fileIdentity(file);
    if (!identity || !matchesIdentity(file, identity))
      return refused("invalid-destination");
    const current =
      currentSessionPath !== undefined && sameFile(file, currentSessionPath);
    if (current && kind === "archive") return { kind: "deferred" };
    if (current) return refused("current");
    const keys = protectedKeys(protect);
    if (keys.has(file) || protect.some((path) => sameFile(path, file)))
      return refused("protected");
    const dir = dirname(file),
      physicalDir = realpathSync(dir);
    let files = [file, ...descendantFiles(dir, file)];
    if (!matchesIdentity(file, identity)) return refused("invalid-destination");
    const originalCount = files.length;
    let twins = 0;
    let targetDir: string | undefined;
    if (kind === "delete") {
      files = [
        ...new Set(
          files.flatMap((path) =>
            physicalTwinCandidates(path).filter(existsSync),
          ),
        ),
      ];
      twins = files.length - originalCount;
      if (
        files.some(
          (path) =>
            keys.has(resolve(path)) || protect.some((p) => sameFile(p, path)),
        )
      )
        return refused("protected");
    } else {
      files = movableFiles(files, dir, keys);
      targetDir = join(
        kind === "archive" ? archiveRoot() : sessionsRoot(),
        basename(physicalDir),
      );
    }
    const accepted: string[] = [];
    for (const [index, path] of files.entries()) {
      if (!matchesIdentity(file, identity))
        return refused("invalid-destination");
      if (kind === "delete") {
        const sourceTree = isArchived(path) ? archiveRoot() : sessionsRoot();
        const companions = safeCompanions(dirname(path), path, sourceTree);
        if (!companions) return refused("invalid-destination");
        if (hasProtectedCompanion(companions, protect))
          return refused("protected");
      } else {
        const check = preflightMoveCandidate(
          path,
          dirname(path),
          targetDir!,
          kind,
          index === 0,
          protect,
        );
        if (check.kind === "refused") return refused(check.reason);
        if (check.kind === "skip") continue;
      }
      accepted.push(realpathSync(path));
    }
    if (!matchesIdentity(file, identity)) return refused("invalid-destination");
    return {
      kind: "ok",
      sessions: accepted.length,
      twins: Math.max(0, twins),
      paths: accepted,
    };
  } catch {
    return refused("invalid-destination");
  }
}

import { statSync } from "node:fs";
import { basename } from "node:path";
import { archiveRoot, sessionsRoot } from "../paths.ts";
import {
  safeCompanions,
  hasProtectedCompanion,
  safeCompanionTargets,
} from "./companions.ts";
import {
  safeJoinTarget,
  sameFile,
  sameProspectiveFile,
} from "./file-identity.ts";

type MoveCheck =
  | { kind: "ok"; companions: string[] }
  | { kind: "skip" }
  | {
      kind: "refused";
      reason: "protected" | "live-exists" | "invalid-destination";
    };
/** Shared, operation-specific disk plan used before any session moves. */
export function preflightMoveCandidate(
  file: string,
  from: string,
  to: string,
  kind: "archive" | "restore",
  root: boolean,
  protect: readonly string[],
): MoveCheck {
  const sourceRoot = kind === "archive" ? sessionsRoot() : archiveRoot();
  const targetRoot = kind === "archive" ? archiveRoot() : sessionsRoot();
  if (kind === "restore" && !root) {
    const target = safeJoinTarget(to, basename(file), targetRoot);
    if (target.kind === "unsafe")
      return { kind: "refused", reason: "invalid-destination" };
    if (target.kind === "inside") return { kind: "skip" };
  }
  const companions = safeCompanions(from, file, sourceRoot);
  if (!companions) return { kind: "refused", reason: "invalid-destination" };
  if (hasProtectedCompanion(companions, protect))
    return { kind: "refused", reason: "protected" };
  if (!safeCompanionTargets(companions, from, to, targetRoot))
    return { kind: "refused", reason: "invalid-destination" };
  const target = safeJoinTarget(to, basename(file), targetRoot);
  if (target.kind === "unsafe")
    return { kind: "refused", reason: "invalid-destination" };
  if (
    protect.some(
      (p) => sameFile(target.path, p) || sameProspectiveFile(target.path, p),
    )
  )
    return { kind: "refused", reason: "protected" };
  if (target.kind === "inside") {
    if (kind === "restore" && root)
      return { kind: "refused", reason: "live-exists" };
    if (kind === "archive" && !statSync(target.path).isFile())
      return { kind: "refused", reason: "invalid-destination" };
  }
  return { kind: "ok", companions };
}

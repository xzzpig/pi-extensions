import { sessionsRoot, underRoot } from "../paths.ts";
import type { FileIdentity } from "./file-identity.ts";
import type { ArchiveDescriptor } from "./storage/backend.ts";
import { createArchiveBackend } from "./storage/factory.ts";
import { planFileSubtree } from "./storage/file-plan.ts";
export type OperationKind = "archive" | "restore" | "delete";
export type SubtreePlan =
  | { kind: "ok"; sessions: number; twins: number; paths: string[] }
  | {
      kind: "refused";
      reason:
        | "current"
        | "protected"
        | "live-exists"
        | "invalid-destination"
        | "cross-device";
    }
  | { kind: "deferred" };
export function planSubtree(
  recordPath: string,
  kind: OperationKind,
  protect: readonly string[] = [],
  currentSessionPath?: string,
  publishedIdentity?: Pick<FileIdentity, "realPath" | "dev" | "ino">,
  ambiguousForeignParentKeys: ReadonlySet<string> = new Set(),
  descriptor?: ArchiveDescriptor,
): SubtreePlan {
  try {
    return planFileSubtree(
      descriptor ?? createArchiveBackend().descriptor,
      recordPath,
      kind,
      protect,
      currentSessionPath,
      publishedIdentity,
      ambiguousForeignParentKeys,
    );
  } catch {
    return { kind: "refused", reason: "invalid-destination" };
  }
}

/** Re-evaluate related records on execution, but never substitute a newer selected root. */
export async function planArchivedSelection(
  backend: import("./storage/backend.ts").SessionArchiveBackend,
  selected: import("./storage/backend.ts").ArchivedSessionRef,
  action: "delete" | "restore",
  protect: readonly string[] = [],
) {
  const { selectedArchiveTree } = await import("./archive-relations.ts");
  const protectedOrigins = new Set(
    protect.map((file) => underRoot(sessionsRoot(), file)),
  );
  const isProtected = ({
    origin,
    sourceAlias,
  }: import("./storage/payload.ts").SessionMetadata) =>
    protectedOrigins.has(origin) ||
    (sourceAlias !== undefined && protectedOrigins.has(sourceAlias));
  const members = await selectedArchiveTree(backend, selected, (entry) => {
    if (!isProtected(entry.metadata!)) return false;
    if (action === "delete") throw new Error("Protected session");
    return true;
  });
  if (isProtected(members[0]!.metadata!)) throw new Error("Protected session");
  const records = members.map((entry) => entry.ref);
  return { members, plan: await backend.prepare({ action, records, protect }) };
}

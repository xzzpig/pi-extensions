import type { SessionRecord } from "../types.ts";
import type { SessionCtx } from "../commands.ts";
import { sameFile } from "./file-identity.ts";
import type { MutationScope } from "./mutation-log.ts";
import {
  planArchivedSelection,
  planSubtree,
  type OperationKind,
  type SubtreePlan,
} from "./subtree-plan.ts";
import { ambiguousArchiveParentKeys } from "./remote-parent-safety.ts";
import type { ArchivePlan, SessionArchiveBackend } from "./storage/backend.ts";
import { archiveCacheKey } from "./storage/backend.ts";

export async function prepareSelection(
  backend: SessionArchiveBackend,
  record: SessionRecord,
  action: OperationKind,
  current?: string,
): Promise<{ plan: ArchivePlan; paths: string[] }> {
  const protect = current ? [current] : [];
  if (record.actionable === false)
    throw new Error("Invalid session destination");
  if (action !== "archive") {
    if (!record.archiveRef) throw new Error("Missing archive reference");
    const { members, plan } = await planArchivedSelection(
      backend,
      record.archiveRef,
      action,
      protect,
    );
    return { plan, paths: members.map((row) => archiveCacheKey(row.ref)) };
  }
  const file = record.info.path;
  const ambiguous = await ambiguousArchiveParentKeys(backend, file);
  const tree = planSubtree(
    file,
    action,
    protect,
    current,
    record.physicalIdentity,
    ambiguous,
    backend.descriptor,
  );
  if (tree.kind !== "ok")
    throw new Error(
      tree.kind === "refused"
        ? tree.reason
        : "Current session must be deferred",
    );
  return {
    plan: await backend.prepare({ action, sources: tree.paths, protect }),
    paths: tree.paths,
  };
}

export async function confirmSelection(
  backend: SessionArchiveBackend,
  record: SessionRecord,
  action: OperationKind,
  current?: string,
): Promise<SubtreePlan> {
  if (action === "archive" && current && sameFile(current, record.info.path))
    return { kind: "deferred" };
  const { paths } = await prepareSelection(backend, record, action, current);
  return { kind: "ok", paths, sessions: paths.length, twins: 0 };
}

export async function executeSelection(
  backend: SessionArchiveBackend,
  record: SessionRecord,
  action: OperationKind,
  current?: string,
  mutation?: MutationScope,
) {
  const { plan } = await prepareSelection(backend, record, action, current);
  const results = await plan.execute();
  for (const item of results) {
    if (item.installed) mutation?.recordTouched(item.installed);
    if (item.published && typeof item.source === "string")
      mutation?.recordTouched(item.source);
    if (item.status === "partial") mutation?.markUncertain();
  }
  return results;
}

import { requireComplete } from "./storage/group-result.ts";
export { requireComplete } from "./storage/group-result.ts";
export async function toggleSelection(
  ctx: SessionCtx,
  record: SessionRecord,
  mutation: MutationScope,
  defer: () => boolean,
) {
  const current = ctx.sessionManager.getSessionFile();
  if (!record.archived && current && sameFile(record.info.path, current))
    return { moved: [], deferred: defer(), pendingFailures: [] };
  const results = await executeSelection(
    (record.archiveBackend ?? record.archiveTarget)!,
    record,
    record.archived ? "restore" : "archive",
    current,
    mutation,
  );
  const pendingFailures = results.flatMap((item) =>
    item.pendingFailure ? [item.pendingFailure] : [],
  );
  const moved = results
    .filter((item) => item.status === "completed")
    .flatMap((item) =>
      item.installed
        ? [item.installed]
        : item.published
          ? [archiveCacheKey(item.published)]
          : [],
    );
  try {
    requireComplete(results);
  } catch (error) {
    mutation.markPartial();
    return { moved, deferred: false, pendingFailures, failure: error };
  }
  return { moved, deferred: false, pendingFailures };
}

export async function renameArchived(record: SessionRecord, name: string) {
  const backend = record.archiveBackend;
  if (!backend?.descriptor.capabilities.rename || !backend.rename)
    throw new Error("Archive does not support renaming");
  if (!record.archiveRef || record.actionable === false || !name.trim())
    throw new Error("Invalid session destination");
  return backend.rename(record.archiveRef, name.trim());
}

export async function deleteArchivedSelection(
  ctx: SessionCtx,
  record: SessionRecord,
  onMutation?: (result: import("./mutation-log.ts").MutationResult) => void,
): Promise<import("../delete.ts").DeleteResult> {
  const backend = record.archiveBackend!;
  if (backend.deleteMounted) {
    const { deleteRemoteSession } = await import("./delete-with-mutation.ts");
    return deleteRemoteSession(ctx, record, onMutation);
  }
  const results = await executeSelection(
    backend,
    record,
    "delete",
    ctx.sessionManager.getSessionFile(),
  );
  const paths = (ok: boolean) =>
    results
      .filter((r) => (r.status === "completed") === ok)
      .map((r) =>
        typeof r.source === "string" ? r.source : archiveCacheKey(r.source),
      );
  const deleted = paths(true),
    failed = paths(false);
  try {
    requireComplete(results);
    ctx.ui.notify(`Deleted ${deleted.length} sessions`, "info");
  } catch (error) {
    ctx.ui.notify(String(error), "error");
  }
  return { deleted, failed, refused: false };
}

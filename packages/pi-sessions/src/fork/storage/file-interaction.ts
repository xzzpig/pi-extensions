import { fileSnapshot, type RemoteSessionRef } from "./file-snapshot.ts";
import type { ArchiveObservation } from "./backend.ts";
import type { SessionRecord } from "../../types.ts";
import { archiveRoot, sessionsRoot } from "../../paths.ts";
import { sameFile, regularSession } from "../file-identity.ts";
import {
  planSubtree,
  type OperationKind,
  type SubtreePlan,
} from "../subtree-plan.ts";
import { ambiguousArchiveParentKeys } from "../remote-parent-safety.ts";
import { preflightRemoteArchiveSources } from "./transfer-operations.ts";
import { planRemoteDelete, planRemoteRestore } from "./remote-actions.ts";
import {
  checkCompanions,
  type InteractiveCheck,
} from "./remote-companion-check.ts";
import {
  isRemoteSummaryReused,
  verifyReusedRemoteSummary,
  invalidateRemoteBrowseForLayout,
} from "./browse-summary-cache.ts";
import { createArchiveBackend } from "./factory.ts";
import { resolveArchiveLocation } from "./config.ts";
import { RcloneArchiveBackend } from "./rclone-backend.ts";

function selected(snapshot: RemoteSessionRef) {
  const backend = createArchiveBackend(snapshot.location);
  if (!(backend instanceof RcloneArchiveBackend))
    throw new Error("Invalid archive selection");
  return backend;
}

export function invalidateSummary(token: ArchiveObservation) {
  const snapshot = fileSnapshot(token);
  invalidateRemoteBrowseForLayout(snapshot.layout);
}
export function mountedRecordRoot(record: SessionRecord) {
  if (record.archiveBackend && !record.archiveBackend.containsSession)
    throw new Error("Logical archive rows have no mounted path");
  if (
    record.archiveTarget?.descriptor.capabilities.nativeMove &&
    createArchiveBackend().descriptor.id !== record.archiveTarget.descriptor.id
  )
    throw new Error("Archive library changed");
  if (record.archiveRef) {
    const backend = createArchiveBackend();
    if (backend.descriptor.id !== record.archiveRef.backendId)
      throw new Error("Archive library changed");
    if ("checkMounted" in backend) backend.checkMounted(record);
  }
  return record.archived ? archiveRoot() : sessionsRoot();
}
export function availableFileRecord(record: SessionRecord) {
  try {
    return regularSession(record.info.path, mountedRecordRoot(record));
  } catch {
    return false;
  }
}
export function deferredChecks() {
  try {
    return (
      createArchiveBackend(resolveArchiveLocation({ validateOverlap: false }))
        .descriptor.capabilities.batchPreview === "deferred"
    );
  } catch {
    return false;
  }
}
export function activeDeleteCheck(record: SessionRecord) {
  if (record.archived) return;
  const backend =
    record.archiveTarget ??
    (deferredChecks() ? createArchiveBackend() : undefined);
  if (backend?.descriptor.capabilities.deleteScope === "selected-side")
    return ambiguousArchiveParentKeys(backend, record.info.path);
}
export function planLiveFile(
  record: SessionRecord,
  kind: OperationKind,
  current?: string,
): Promise<SubtreePlan> | undefined {
  if (record.archived || kind === "restore") return;
  if (record.archiveTarget?.descriptor.capabilities.nativeMove) return;
  if (record.archiveTarget && kind === "delete") {
    const target = record.archiveTarget;
    return ambiguousArchiveParentKeys(target, record.info.path).then((keys) =>
      planSubtree(
        record.info.path,
        kind,
        current ? [current] : [],
        current,
        record.physicalIdentity,
        keys,
        target.descriptor,
      ),
    );
  }
  let backend;
  try {
    backend =
      record.archiveTarget ??
      createArchiveBackend(resolveArchiveLocation({ validateOverlap: false }));
  } catch (error) {
    return Promise.reject(error);
  }
  if (!(backend instanceof RcloneArchiveBackend)) return;
  const protect = current ? [current] : [];
  const plan = (ambiguous?: Set<string>) =>
    planSubtree(
      record.info.path,
      kind,
      protect,
      current,
      record.physicalIdentity,
      ambiguous,
      backend.descriptor,
    );
  if (kind === "archive" && current && sameFile(record.info.path, current))
    return Promise.resolve(plan());
  return ambiguousArchiveParentKeys(backend, record.info.path).then(
    async (keys) => {
      const selection = plan(keys);
      if (selection.kind === "ok" && kind === "archive")
        await preflightRemoteArchiveSources(
          backend.files.client,
          backend.location,
          selection.paths,
          protect,
          record.physicalIdentity,
        );
      return selection;
    },
  );
}
export async function planFileRecord(
  token: ArchiveObservation,
  kind: OperationKind,
  interactive: InteractiveCheck,
  signal: AbortSignal,
  current?: string,
  owner?: RcloneArchiveBackend,
): Promise<SubtreePlan> {
  const snapshot = fileSnapshot(token);
  const backend = owner ?? selected(snapshot);
  const { slug, filename } = snapshot.layout;
  const options = { expected: snapshot, interactive, signal };
  if (kind === "archive")
    return { kind: "refused", reason: "invalid-destination" };
  const plan =
    kind === "delete"
      ? await planRemoteDelete(
          backend.files.client,
          backend.location,
          { slug, filename },
          options,
        )
      : await planRemoteRestore(
          backend.files.client,
          backend.location,
          { slug, filename },
          { ...options, protect: current ? [current] : [] },
        );
  return plan.kind === "ok"
    ? { kind: "ok", sessions: plan.sessions, twins: 0, paths: plan.paths }
    : plan;
}
export async function verifyForOpen(
  token: ArchiveObservation,
  signal: AbortSignal,
  owner?: RcloneArchiveBackend,
) {
  const snapshot = fileSnapshot(token);
  const client = (owner ?? selected(snapshot)).files.client;
  const summary = isRemoteSummaryReused(snapshot)
    ? await verifyReusedRemoteSummary(client, snapshot, signal)
    : snapshot.summary;
  if (!summary) throw new Error("Invalid session destination");
  await checkCompanions(client, { layout: snapshot.layout, summary }, signal);
}

import { ArchiveGroupError, requireComplete } from "../storage/group-result.ts";
import {
  archiveSnapshot,
  createArchiveBackend,
  type ArchiveFactory,
} from "../storage/factory.ts";
import { noteRead } from "../io-probe.ts";
import { dirname } from "node:path";
import { statSync } from "node:fs";

import {
  Changed,
  createLocalHost,
  prepare,
  releaseBatchIndex,
  scanRoot,
  unchanged,
  type preview,
} from "./plan.ts";
import {
  alwaysPermit,
  emitBatchProgress,
  sameBatchTarget,
  type BatchAction,
  type BatchProgressEvent,
  type BatchProgressListener,
  type BatchTargetSnapshot,
  type HostSnapshot,
  type HostSnapshotCheckpoint,
  type HostSnapshotProvider,
  type TreeOutcome,
  type TreePermitDecision,
  type TreePermitProvider,
} from "./protocol.ts";

export interface ExecuteOptions {
  factory?: ArchiveFactory;
  host?: HostSnapshotProvider;
  permits?: TreePermitProvider;
  progress?: BatchProgressListener;
  onTreeResult?: (outcome: TreeOutcome) => void;
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export async function execute(
  batch: Awaited<ReturnType<typeof preview>>,
  options: ExecuteOptions = {},
) {
  const { req, location, trees, index } = batch;
  const host = options.host ?? createLocalHost(req, options.factory);
  const permits = options.permits ?? alwaysPermit;
  const approvedTarget: BatchTargetSnapshot = {
    archiveConfig: batch.archiveConfig,
    location,
    libraryId: batch.libraryId,
    resolvedPath: batch.libraryId === undefined ? batch.target : undefined,
  };
  const result = {
    completed: 0,
    skipped: batch.skipped.length,
    reasons: new Set(batch.skipped),
    failed: 0,
    remaining: trees.length,
    error: "",
  };
  const treeTotal = trees.length;
  let finished = 0;
  const emitTree = (
    action: BatchAction,
    treeIndex: number,
    extra: Partial<BatchProgressEvent> = {},
  ) =>
    emitBatchProgress(options.progress, {
      phase: "execute",
      action,
      unit: "tree",
      completed: finished,
      total: treeTotal,
      treeIndex,
      treeTotal,
      ...extra,
    });
  const readHost = (checkpoint?: HostSnapshotCheckpoint) =>
    host.snapshot(checkpoint);
  const checkTarget = (snapshot: BatchTargetSnapshot) => {
    if (!sameBatchTarget(snapshot, approvedTarget))
      throw new Error("Archive target changed");
  };
  const checkWorkerTarget = () => {
    const backend = options.factory
      ? options.factory(batch.descriptor)
      : createArchiveBackend(batch.location);
    if (!options.factory) checkTarget(archiveSnapshot());
    if (backend.descriptor.id !== batch.descriptor.id)
      throw new Error("Archive target changed");
    return backend;
  };
  try {
    for (const [position, tree] of trees.entries()) {
      const treeIndex = position + 1;
      // Before a permit, target drift or an unavailable host leaves the
      // current and all later approved trees unattempted.
      emitTree("target-check", treeIndex, { path: tree.root });
      try {
        checkTarget(readHost("target"));
      } catch (error) {
        result.error = errorMessage(error);
        break;
      }
      let decision: TreePermitDecision;
      try {
        decision = await permits.acquire({
          treeIndex,
          treeTotal,
          root: tree.root,
        });
      } catch (error) {
        result.error = errorMessage(error);
        break;
      }
      if (!decision.allowed) {
        if (decision.reason && decision.reason !== "stopped")
          result.error = decision.reason;
        break;
      }
      let outcome: TreeOutcome | undefined;
      try {
        // The backend resolves archiveRoot() from the worker's own environment,
        // independently of the host snapshot used before the permit.
        const backend = checkWorkerTarget();
        const dir = dirname(tree.root);
        function verify(
          paths: string[],
          check?: {
            expectedCurrent: string | undefined;
            endCheckpoint?: HostSnapshotCheckpoint;
          },
        ): HostSnapshot {
          emitTree("verify", treeIndex, { path: tree.root });
          noteRead({
            kind: "batchCheckpoint",
            path: tree.root,
            checkpoint:
              check?.endCheckpoint === "beforeWrite" ? "beforeWrite" : "verify",
            paths: paths.length,
          });
          const snapshot = readHost("verify");
          checkTarget(snapshot);
          const fresh =
            statSync(dir, { throwIfNoEntry: false }) &&
            scanRoot(dir, req, index, tree.root, {
              liveOnly: !batch.descriptor.capabilities.nativeMove,
              current: snapshot.current,
            });
          if (
            !fresh ||
            fresh.reason ||
            fresh.key !== tree.key ||
            !unchanged(paths, tree.snapshot)
          )
            throw new Changed(fresh?.reason ?? "membership or file changed");
          // Read the host again at the handoff boundary; target drift fails
          // the tree, and local beforeWrite protection must match preparation.
          emitTree("target-check", treeIndex, { path: tree.root });
          const endSnapshot = readHost(check?.endCheckpoint ?? "verify");
          checkTarget(endSnapshot);
          if (check && endSnapshot.current !== check.expectedCurrent)
            throw new Changed("protected");
          return endSnapshot;
        }
        verify([...tree.snapshot.keys()]);
        const transfer = !batch.descriptor.capabilities.nativeMove;
        const action = transfer ? "upload" : "local-archive";
        const beforeWrite = (paths: string[]) => {
          verify(paths, {
            expectedCurrent: plan.protect?.[0],
            endCheckpoint: transfer ? "verify" : "beforeWrite",
          });
          checkWorkerTarget();
          emitTree(action, treeIndex, { path: tree.root });
        };
        const plan = await prepare(tree, req, backend, beforeWrite, {
          host,
          progress: options.progress,
          progressContext: {
            phase: "execute",
            treeIndex,
            treeTotal,
            completed: finished,
          },
        });
        if (!plan.paths) {
          if (
            [
              "changed or ambiguous",
              "protected",
              "current",
              "deferred",
            ].includes(plan.reason)
          )
            throw new Changed(plan.reason);
          throw new Error(plan.reason);
        }
        if (plan.prepared.backendId !== batch.descriptor.id)
          throw new Error("Archive target changed");
        if (!transfer) {
          verify(plan.paths, { expectedCurrent: plan.protect[0] });
          emitTree(action, treeIndex, { path: tree.root });
        }
        const results = await plan.prepared.execute();
        if (results.some((item) => item.pendingFailure))
          throw new ArchiveGroupError(results);
        requireComplete(results);
        if (results.length !== tree.snapshot.size)
          throw new Error("Incomplete archive group");
        result.completed++;
        outcome = { kind: "completed", treeIndex, root: tree.root };
      } catch (error) {
        if (error instanceof Changed) {
          result.skipped++;
          result.reasons.add(error.message);
          outcome = {
            kind: "skipped",
            treeIndex,
            root: tree.root,
            reason: error.message,
          };
        } else {
          result.failed++;
          result.error = `${tree.root}: ${error}`;
          result.remaining--;
          finished++;
          const failure = errorMessage(error);
          options.onTreeResult?.({
            kind: "failed",
            treeIndex,
            root: tree.root,
            error: failure,
          });
          emitTree("tree-complete", treeIndex, { path: tree.root });
          break;
        }
      }
      result.remaining--;
      finished++;
      if (outcome) options.onTreeResult?.(outcome);
      emitTree("tree-complete", treeIndex, { path: tree.root });
    }
    return result;
  } finally {
    releaseBatchIndex(index);
  }
}

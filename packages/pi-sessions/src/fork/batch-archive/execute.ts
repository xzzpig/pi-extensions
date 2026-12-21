import { hasProtectedCompanion } from "../companions.ts";
import { sameFile } from "../file-identity.ts";
import { noteRead } from "../io-probe.ts";
import { publishMutation } from "../mutation-events.ts";
import { beginMutation } from "../mutation-log.ts";
import { executeRemoteArchivePlans } from "../remote-operations.ts";
import { forgetAfterMutation } from "../archive-with-mutation.ts";
import {
  resolveArchiveLocation,
  resolvedProspective,
} from "../storage/config.ts";
import { dirname } from "node:path";
import { statSync } from "node:fs";
import { runArchiveWithResultImpl } from "../archive-with-mutation.ts";
import {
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

class Changed extends Error {}
export interface ExecuteOptions {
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
  const host = options.host ?? createLocalHost(req);
  const permits = options.permits ?? alwaysPermit;
  const approvedTarget: BatchTargetSnapshot = {
    archiveConfig: batch.archiveConfig,
    location,
    resolvedPath: batch.target,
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
  const checkTarget = (snapshot: HostSnapshot) => {
    if (!sameBatchTarget(snapshot, approvedTarget))
      throw new Error("Archive target changed");
  };
  const checkWorkerTarget = () => {
    const archiveConfig = process.env.PI_SESSIONS_ARCHIVE_DIR;
    const location = resolveArchiveLocation();
    const resolvedPath =
      location.kind === "local"
        ? resolvedProspective(location.root)
        : location.target;
    if (
      !sameBatchTarget(
        { archiveConfig, location, resolvedPath },
        approvedTarget,
      )
    )
      throw new Error("Archive target changed");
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
        checkWorkerTarget();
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
        const plan = await prepare(tree, req, location, {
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
            ["changed or ambiguous", "protected", "current", "deferred"].includes(
              plan.reason,
            )
          )
            throw new Changed(plan.reason);
          throw new Error(plan.reason);
        }
        if (plan.remote) {
          const { plans, client, location: target } = plan.remote;
          const endSnapshot = verify(plans.map((p) => p.source));
          // Target probes yield to Pi; protect the current session at handoff,
          // including nested files in the prepared companion directories.
          const current = endSnapshot.current;
          const protect = current ? [current] : [];
          if (
            current &&
            plans.some(
              (p) =>
                sameFile(p.source, current) ||
                hasProtectedCompanion(p.snapshot.companions.roots, protect),
            )
          )
            throw new Changed("protected");
          // Final remote handoff check against the worker's effective target.
          checkWorkerTarget();
          const mutation = beginMutation();
          try {
            emitTree("upload", treeIndex, { path: tree.root });
            const r = await executeRemoteArchivePlans(
              client,
              target,
              plans,
              protect,
              mutation,
            );
            if (r.pendingFailure)
              throw new Error(
                `Completed transfers: ${r.moved.join(", ")}; pending marker cleanup failed for completed path ${r.pendingFailure}; not attempted: ${r.remaining.join(", ")}`,
              );
            if (r.failedPath || r.moved.length !== plans.length)
              throw new Error(
                `Completed: ${r.moved.join(", ")}; failed: ${r.failedPath ?? "incomplete transfer"}; not attempted: ${r.remaining.join(", ")}. ${r.failure ?? ""}`,
              );
          } finally {
            const outcome = mutation.endMutation();
            forgetAfterMutation(outcome);
            publishMutation(outcome);
          }
        } else {
          // Even local preparation yields before the backend can reject a missing root.
          verify(plan.paths, { expectedCurrent: plan.protect[0] });
          emitTree("local-archive", treeIndex, { path: tree.root });
          const {
            moved,
            error,
            mutationResult: m,
          } = runArchiveWithResultImpl(tree.root, {
            protect: plan.protect,
            expectedIdentity: plan.id,
            beforeWrite: (paths) => {
              verify(paths, {
                expectedCurrent: plan.protect[0],
                endCheckpoint: "beforeWrite",
              });
              // Final local handoff check and restore the write action after verify.
              checkWorkerTarget();
              emitTree("local-archive", treeIndex, { path: tree.root });
            },
          });
          publishMutation(m);
          if (error) throw error;
          if (
            m.partial ||
            m.refusal ||
            m.mutationUncertain ||
            moved.length !== tree.snapshot.size
          )
            throw new Error(
              `Partial archive (${moved.length}/${tree.snapshot.size}): ${m.refusal ?? moved.join(", ")}`,
            );
        }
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

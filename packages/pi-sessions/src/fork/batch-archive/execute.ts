import { hasProtectedCompanion } from "../companions.ts";
import { sameFile } from "../file-identity.ts";
import { planSubtree } from "../subtree-plan.ts";
import { publishMutation } from "../mutation-events.ts";
import { beginMutation } from "../mutation-log.ts";
import { executeRemoteArchivePlans } from "../remote-operations.ts";
import { forgetAfterMutation } from "../archive-with-mutation.ts";
import { dirname } from "node:path";
import { statSync } from "node:fs";
import { runArchiveWithResultImpl } from "../archive-with-mutation.ts";
import {
  resolveArchiveLocation,
  resolvedProspective,
} from "../storage/config.ts";
import { prepare, scan, unchanged, type preview } from "./plan.ts";
class Changed extends Error {}
export async function execute(batch: Awaited<ReturnType<typeof preview>>) {
  const { req, location, trees } = batch;
  const result = {
    completed: 0,
    skipped: batch.skipped.length,
    reasons: new Set(batch.skipped),
    failed: 0,
    remaining: trees.length,
    error: "",
  };
  const sameTarget = () =>
    JSON.stringify(resolveArchiveLocation()) === JSON.stringify(location) &&
    (location.kind !== "local" ||
      resolvedProspective(location.root) === batch.target);
  for (const tree of trees) {
    try {
      if (!sameTarget()) {
        result.error = "Archive target changed";
        break;
      }
      const dir = dirname(tree.root);
      function verify(paths: string[]) {
        if (!sameTarget()) throw new Error("Archive target changed");
        const fresh =
          statSync(dir, { throwIfNoEntry: false }) &&
          scan(dir, req).find((t) => t.root === tree.root);
        if (
          !fresh ||
          fresh.reason ||
          fresh.key !== tree.key ||
          !unchanged(paths, tree.snapshot)
        )
          throw new Changed(fresh?.reason ?? "membership or file changed");
      }
      verify([...tree.snapshot.keys()]);
      const plan = await prepare(tree, req, location);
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
        verify(plans.map((p) => p.source));
        // Target probes yield to Pi; protect the current session at handoff,
        // including nested files in the prepared companion directories.
        const current = req.current();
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
        const mutation = beginMutation();
        try {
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
        verify(plan.paths);
        const current = req.current();
        const protect = current ? [current] : [];
        if (current !== plan.protect[0]) {
          const checked = planSubtree(
            tree.root,
            "archive",
            protect,
            current,
            plan.id,
          );
          if (
            checked.kind === "refused" &&
            checked.reason !== "protected" &&
            checked.reason !== "current"
          )
            throw new Error(checked.reason);
          if (checked.kind !== "ok" || !unchanged(checked.paths, tree.snapshot))
            throw new Changed("protected");
        }
        const {
          moved,
          error,
          mutationResult: m,
        } = runArchiveWithResultImpl(tree.root, {
          protect,
          expectedIdentity: plan.id,
          beforeWrite: verify,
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
    } catch (error) {
      if (error instanceof Changed) {
        result.skipped++;
        result.reasons.add(error.message);
      } else {
        result.failed++;
        result.error = `${tree.root}: ${error}`;
        result.remaining--;
        break;
      }
    }
    result.remaining--;
  }
  return result;
}

import { isDeepStrictEqual } from "node:util";
import { resolveProjectRoot } from "./change-paths.ts";
import { projectRecords, type ProjectGoalBinding } from "./project-records.ts";
import {
  loadGoalWorkflowPeerFacet,
  readGoalWorkflowService,
  readLogicalGoalSnapshot,
  requireGoalXSupport,
} from "./dependencies.ts";
import {
  buildOpsxAuditorOverride,
  OPSX_REVIEWER_AGENT_NAME,
} from "./final-gate.ts";
import { readPlanRevision } from "./plan-revision.ts";

interface AuditBinding {
  sessionId: string;
  project: string;
  binding: ProjectGoalBinding;
  preparingBinding?: ProjectGoalBinding;
  /** Throws on wrong session/branch or missing required actual policy. */
  assertCurrent(): void;
  /** Observes successful native completion; cannot force native completion. */
  onCompleted(): void;
}

/** Reuses native Goal-X audit and commit. Does not gate individual task updates. */
export async function installImplementationAudit(input: AuditBinding) {
  const peer = await loadGoalWorkflowPeerFacet();
  const service = readGoalWorkflowService(peer, input.sessionId);
  const root = resolveProjectRoot(input.project);
  const { goalId, changeId, revisionHash } = input.binding;
  const records = projectRecords(root);
  function assertBinding(expected = input.binding) {
    input.assertCurrent();
    if (!isDeepStrictEqual(records.readBinding(goalId), expected))
      throw new Error(
        "The native goal no longer has the same OpenSpec binding.",
      );
    if (
      readPlanRevision(root, changeId).revisionHash !== revisionHash ||
      records.readReview(changeId, revisionHash)?.verdict !== "OKAY" ||
      (input.binding.mode === "agent" &&
        records.readReview(changeId, revisionHash)?.scope !== "delegation")
    )
      throw new Error(
        "The specification changed or no longer has a confirmed independent review.",
      );
    const logical = readLogicalGoalSnapshot(input.sessionId, service);
    if (logical.identity.goalId !== goalId)
      throw new Error("The bound OpenSpec goal is no longer focused.");
    return logical.identity;
  }
  assertBinding(input.preparingBinding);
  const goalX = requireGoalXSupport();
  const undo = peer.registerGoalWorkflowGuard(
    input.sessionId,
    goalId,
    "pi-openspec-x/native-audit",
    (identity, context) => {
      try {
        if (
          context.signal.aborted ||
          context.sessionId !== input.sessionId ||
          resolveProjectRoot(context.cwd) !== root ||
          !isDeepStrictEqual(assertBinding(), identity)
        )
          return {
            ok: false,
            reason: "OpenSpec native audit context changed.",
          };
        if (context.stage === "before-audit") {
          return {
            ok: true,
            beforeAuditLaunch(request) {
              return (
                request.agent === OPSX_REVIEWER_AGENT_NAME &&
                request.ownerRunId === goalId &&
                // Goal-X disposes the predicate's budget signal when the check returns.
                // Native admission checks the audit attempt's own cancellation signal.
                isDeepStrictEqual(assertBinding(), identity)
              );
            },
          };
        }
        if (
          !context.auditApproval?.auditId ||
          context.auditApproval.agent !== OPSX_REVIEWER_AGENT_NAME
        )
          return {
            ok: false,
            reason:
              "This OpenSpec goal requires an independent approval from opsx-reviewer; skipping audit cannot complete it.",
          };
        return {
          ok: true,
          onCommitted() {
            input.onCompleted();
          },
        };
      } catch (error) {
        return {
          ok: false,
          reason:
            error instanceof Error
              ? error.message
              : "OpenSpec audit binding could not be confirmed.",
        };
      }
    },
  );
  try {
    const override = buildOpsxAuditorOverride();
    goalX.setGoalAuditorOverride(goalId, {
      ...override,
      instructions: `${override.instructions}\nReview OpenSpec change ${changeId} at reviewed revision ${revisionHash}. Use the actual Goal-X execution window, not unrelated prior dirt. User self-check after delivery is not a completion gate; do not claim the user performed it.`,
    });
    return undo;
  } catch (error) {
    undo();
    throw error;
  }
}

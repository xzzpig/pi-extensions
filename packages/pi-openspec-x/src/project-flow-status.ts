import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  describeError,
  goalXAvailability,
  loadGoalWorkflowPeerFacet,
  readGoalWorkflowService,
} from "./dependencies.ts";
import type { registerPlanEntry } from "./plan-entry.ts";
import { readPlanRevision } from "./plan-revision.ts";
import { projectRecords } from "./project-records.ts";

export function createProjectFlowStatus(
  entry: Pick<ReturnType<typeof registerPlanEntry>, "activity">,
) {
  return async function readStatus(
    ctx: ExtensionContext,
    requested?: string,
  ): Promise<string> {
    const activity = entry.activity(ctx);
    const sid = ctx.sessionManager.getSessionId();
    const leaf = ctx.sessionManager.getLeafId();
    let boundChange: string | undefined;
    let awaitingReplan = false;
    if (!activity && goalXAvailability().available) {
      const peer = await loadGoalWorkflowPeerFacet();
      if (
        ctx.sessionManager.getSessionId() !== sid ||
        ctx.sessionManager.getLeafId() !== leaf
      )
        throw new Error(
          "Context changed while reading status; retry in the current session.",
        );
      if (peer.getGoalWorkflowControl(sid)) {
        const focused = readGoalWorkflowService(peer, sid).getIdentity();
        if (focused) {
          const binding = projectRecords(ctx.cwd).readBinding(focused.goalId);
          boundChange = binding?.changeId;
          awaitingReplan =
            !!binding?.replan || binding?.successor?.ready === false;
        }
      }
    }
    const changeId = requested ?? activity?.changeId ?? boundChange;
    if (!changeId) return "No OpenSpec change is active in this session.";
    const phase =
      activity?.changeId === changeId
        ? activity.mode === "plan"
          ? "planning"
          : "implementing"
        : boundChange === changeId
          ? awaitingReplan
            ? "paused for replanning; native resume is unavailable"
            : "bound; not active in this session"
          : "not active in this session";
    try {
      const { projectRoot, revisionHash } = readPlanRevision(ctx.cwd, changeId);
      const review = projectRecords(projectRoot).readReview(
        changeId,
        revisionHash,
      );
      return `OpenSpec ${changeId}: ${phase}; independent review ${review?.verdict ?? "unconfirmed"}.`;
    } catch (error) {
      return `OpenSpec ${changeId}: ${phase}; no reviewable version (${describeError(error)}).`;
    }
  };
}

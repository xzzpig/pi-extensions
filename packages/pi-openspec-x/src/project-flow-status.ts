import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  describeError,
  goalXAvailability,
  loadGoalWorkflowPeerFacet,
  readGoalWorkflowService,
} from "./dependencies.ts";
import type { registerPlanEntry } from "./plan-entry.ts";
import { readPlanRevision } from "./plan-revision.ts";
import { projectRecords, type ProjectGoalBinding } from "./project-records.ts";

type ActivityReader = Pick<
  ReturnType<typeof registerPlanEntry>,
  "observeActivity"
>;

export interface ProjectFlowSnapshot {
  changeId: string;
  phase: "planning" | "implementing" | "bound" | "not active in this session";
  activityToken?: string;
  blocker?: string;
  review:
    | { kind: "current"; verdict: "OKAY" | "ITERATE" | "REJECT" }
    | { kind: "unconfirmed" }
    | { kind: "unavailable"; reason: string };
}

async function focusedBinding(ctx: ExtensionContext) {
  if (!goalXAvailability().available) return;
  const sid = ctx.sessionManager.getSessionId();
  const leaf = ctx.sessionManager.getLeafId();
  const peer = await loadGoalWorkflowPeerFacet();
  if (
    ctx.sessionManager.getSessionId() !== sid ||
    ctx.sessionManager.getLeafId() !== leaf
  )
    throw new Error(
      "Context changed while reading status; retry in the current session.",
    );
  if (!peer.getGoalWorkflowControl(sid)) return;
  const focused = readGoalWorkflowService(peer, sid).getIdentity();
  if (focused) return projectRecords(ctx.cwd).readBinding(focused.goalId);
}

function readCurrentReview(
  cwd: string,
  changeId: string,
  replanId?: string,
): ProjectFlowSnapshot["review"] {
  try {
    const { projectRoot, revisionHash } = readPlanRevision(cwd, changeId);
    const review = projectRecords(projectRoot).readReview(
      changeId,
      revisionHash,
    );
    return review && (!replanId || review.replanId === replanId)
      ? { kind: "current", verdict: review.verdict }
      : { kind: "unconfirmed" };
  } catch (error) {
    return { kind: "unavailable", reason: describeError(error) };
  }
}

function boundBlocker(binding: ProjectGoalBinding) {
  if (binding.replan || binding.successor?.ready === false)
    return "paused for replanning; native resume is unavailable";
}

export function createProjectFlowSnapshot(entry: ActivityReader) {
  return async function readSnapshot(
    ctx: ExtensionContext,
    requested?: string,
  ): Promise<ProjectFlowSnapshot | undefined> {
    let activity = entry.observeActivity(ctx);
    const binding = activity ? undefined : await focusedBinding(ctx);
    // Planning may have started while loading the optional Goal-X peer.
    activity ??= entry.observeActivity(ctx);
    const changeId = requested ?? activity?.changeId ?? binding?.changeId;
    if (!changeId) return;
    const replanId =
      activity?.changeId === changeId
        ? activity.replanId
        : binding?.changeId === changeId
          ? binding.replan?.id
          : undefined;
    const snapshot: ProjectFlowSnapshot = {
      changeId,
      phase: "not active in this session",
      review: readCurrentReview(ctx.cwd, changeId, replanId),
    };
    if (activity?.changeId === changeId) {
      snapshot.activityToken = activity.token;
      snapshot.phase = activity.mode === "plan" ? "planning" : "implementing";
      if (!activity.canContinue)
        snapshot.blocker =
          "current policy or ownership does not allow continuation";
    } else if (!activity && binding?.changeId === changeId) {
      snapshot.phase = "bound";
      snapshot.blocker = boundBlocker(binding);
    }
    return snapshot;
  };
}

export function formatProjectFlowStatus(
  snapshot: ProjectFlowSnapshot | undefined,
) {
  if (!snapshot) return "No OpenSpec change is active in this session.";
  const { changeId, phase, blocker, review } = snapshot;
  let status: string = phase;
  if (phase === "bound")
    status = blocker ?? "bound; not active in this session";
  else if (blocker) status = `${phase}; ${blocker}`;
  const reviewText =
    review.kind === "unavailable"
      ? `no reviewable version (${review.reason})`
      : `independent review ${review.kind === "current" ? review.verdict : "unconfirmed"}`;
  return `OpenSpec ${changeId}: ${status}; ${reviewText}.`;
}

export function createProjectFlowStatus(entry: ActivityReader) {
  const snapshot = createProjectFlowSnapshot(entry);
  return async (ctx: ExtensionContext, requested?: string) =>
    formatProjectFlowStatus(await snapshot(ctx, requested));
}

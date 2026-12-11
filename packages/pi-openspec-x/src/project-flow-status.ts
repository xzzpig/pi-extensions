import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  describeError,
  goalXAvailability,
  loadGoalWorkflowControlFacet,
  loadGoalWorkflowPeerFacet,
  readGoalWorkflowService,
  type GoalWorkflowControl,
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

export function readSessionPosition(ctx: ExtensionContext) {
  return {
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile(),
    leafId: ctx.sessionManager.getLeafId(),
    cwd: ctx.cwd,
  };
}

type GoalFocus = ReturnType<NonNullable<GoalWorkflowControl["getFocus"]>>;

async function prepareGoalFocus(
  pi: Pick<ExtensionAPI, "getAllTools" | "getCommands">,
  ctx: ExtensionContext,
  operation: string,
) {
  const goalXVisible = () =>
    pi.getAllTools().some(({ name }) => name === "update_goal") ||
    pi.getCommands().some(({ name }) => name === "goal-unfocus");
  const before = readSessionPosition(ctx);
  const assertCurrent = () => {
    if (!isDeepStrictEqual(before, readSessionPosition(ctx)))
      throw new Error(`Session or branch changed; retry ${operation}.`);
  };
  const peer = await loadGoalWorkflowControlFacet().then(
    (facet) => ({ facet }),
    (error: unknown) => ({ error }),
  );
  assertCurrent();
  return () => {
    assertCurrent();
    if ("error" in peer) {
      if (goalXVisible()) throw peer.error;
      return;
    }
    // A loaded Goal-X may own focus even when its tools are hidden by the host.
    if (!goalXVisible() && !peer.facet.getGoalWorkflowControl(before.sessionId))
      return;
    const readControl = () =>
      readGoalWorkflowService(peer.facet, before.sessionId);
    const control = readControl();
    const focus = control.getFocus?.();
    if (focus === undefined)
      throw new Error(`Cannot confirm Goal-X focus for ${operation}.`);
    return { before, assertCurrent, readControl, control, focus };
  };
}

/** undefined return means Goal-X is not loaded; null focus means no focused goal. */
export async function readGoalFocus(
  pi: Pick<ExtensionAPI, "getAllTools" | "getCommands">,
  ctx: ExtensionContext,
  operation: string,
) {
  return (await prepareGoalFocus(pi, ctx, operation))();
}

async function displayedGoalIdentity(ctx: ExtensionContext) {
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
  return readGoalWorkflowService(peer, sid).getIdentity();
}

function projectBinding(ctx: ExtensionContext, focus: GoalFocus) {
  return focus ? projectRecords(ctx.cwd).readBinding(focus.goalId) : undefined;
}

async function readDisplayedAssociation(
  entry: ActivityReader,
  ctx: ExtensionContext,
) {
  const activity = entry.observeActivity(ctx);
  if (activity) return { activity };
  const focus = await displayedGoalIdentity(ctx);
  // Planning may have started while loading the optional Goal-X peer.
  const latest = entry.observeActivity(ctx);
  return latest
    ? { activity: latest }
    : { binding: projectBinding(ctx, focus) };
}

export function createCurrentChangeReader(
  pi: Pick<ExtensionAPI, "getAllTools" | "getCommands">,
  entry: ActivityReader,
) {
  function unavailable(error: unknown) {
    return new Error(
      `Cannot resolve the current OpenSpec change: ${describeError(error)} Use an explicit change ID or fix the underlying issue and retry.`,
      { cause: error },
    );
  }
  return async (ctx: ExtensionContext) => {
    // Load the async peer once. Each read, including the one at dispatch,
    // then observes live state synchronously without another promise boundary.
    let readFocus: Awaited<ReturnType<typeof prepareGoalFocus>> | undefined;
    try {
      if (!entry.observeActivity(ctx))
        readFocus = await prepareGoalFocus(
          pi,
          ctx,
          "OpenSpec change selection",
        );
    } catch (error) {
      throw unavailable(error);
    }
    return () => {
      try {
        const activity = entry.observeActivity(ctx);
        if (activity)
          return {
            kind: "activity" as const,
            changeId: activity.changeId,
            token: activity.token,
          };
        if (!readFocus)
          throw new Error("The active OpenSpec flow changed during selection.");
        const focus = readFocus()?.focus;
        const binding =
          focus?.status !== "complete" ? projectBinding(ctx, focus) : undefined;
        if (binding)
          return {
            kind: "binding" as const,
            changeId: binding.changeId,
            focus,
            binding,
          };
        return { kind: "none" as const, focus };
      } catch (error) {
        throw unavailable(error);
      }
    };
  };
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
    const { activity, binding } = await readDisplayedAssociation(entry, ctx);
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

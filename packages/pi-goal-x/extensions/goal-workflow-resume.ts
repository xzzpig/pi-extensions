import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalCore } from "./goal-state.ts";
import {
  getGoalWorkflowControl,
  type GoalWorkflowIdentity,
} from "./goal-workflow-control.ts";

export const GOAL_WORKFLOW_BEFORE_RESUME_EVENT =
  "pi-goal:before-workflow-resume:v1";
export const GOAL_WORKFLOW_RESUME_VERSION = 1;
export type GoalWorkflowResumePreparation =
  | { readonly ok: false; readonly reason: string }
  | {
      readonly ok: true;
      readonly isCurrent: () => boolean;
      readonly release: () => void | Promise<void>;
      readonly onResumed?: () => void;

    };
export interface GoalWorkflowResumeEvent {
  readonly version: 1;
  readonly cwd: string;
  readonly sessionManager: ExtensionContext["sessionManager"];
  readonly sessionId: string;
  readonly goalId: string;
  readonly identity?: GoalWorkflowIdentity;
  readonly signal: AbortSignal;
  /** Register synchronously, without starting work until the callback is invoked. */
  prepare(run: () => Promise<GoalWorkflowResumePreparation>): void;
}

export async function resumeWithWorkflowPreparation(
  core: GoalCore,
  ctx: ExtensionContext,
  stillOwned: () => boolean = () => true,
  timeoutMs = 5_000,
  start: "kickoff" | "user-message" = "kickoff",
): Promise<boolean> {
  if (!stillOwned()) return false;
  const sessionId = ctx.sessionManager.getSessionId();
  const control = getGoalWorkflowControl(sessionId);
  const identity = control?.getIdentity();
  const goalId = core.state.goal?.id;
  if (!goalId) return core.scheduler.resume(ctx, start);
  const branch = ctx.sessionManager.getBranch().map(({ id }) => id);
  const controller = new AbortController();
  const requests: Array<() => Promise<GoalWorkflowResumePreparation>> = [];
  let collecting = true;
  try {
    core.pi.events.emit(
      GOAL_WORKFLOW_BEFORE_RESUME_EVENT,
      Object.freeze({
        version: 1,
        cwd: ctx.cwd,
        sessionManager: ctx.sessionManager,
        sessionId,
        goalId,
        identity,
        signal: controller.signal,
        prepare(run: () => Promise<GoalWorkflowResumePreparation>) {
          if (collecting) requests.push(run);
        },
      } satisfies GoalWorkflowResumeEvent),
    );
  } catch {
    ctx.ui.notify(
      "Could not confirm workflow resume policy; goal not resumed.",
      "warning",
    );
    return false;
  } finally {
    collecting = false;
  }
  if (!requests.length) return stillOwned() && core.scheduler.resume(ctx, start);
  if (requests.length !== 1) {
    ctx.ui.notify(
      "Conflicting workflow resume policies; goal not resumed.",
      "warning",
    );
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let prepared: GoalWorkflowResumePreparation | undefined;
  let resumed = false;
  try {
    const work = Promise.resolve()
      .then(requests[0])
      .then(async (result) => {
        if (controller.signal.aborted && result.ok)
          await releasePreparation(result, ctx);
        return result;
      });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Workflow resume policy timed out."));
      }, timeoutMs);
    });
    prepared = await Promise.race([work, timeout]);
    if (!prepared.ok) throw new Error(prepared.reason);
    const currentBranch = ctx.sessionManager.getBranch();
    core.reconcileFocusedGoalFromDisk(ctx);
    if (
      controller.signal.aborted ||
      !stillOwned() ||
      ctx.sessionManager.getSessionId() !== sessionId ||
      !branch.every((id, i) => currentBranch[i]?.id === id) ||
      !identity ||
      !isDeepStrictEqual(control?.getIdentity(), identity) ||
      !prepared.isCurrent()
    ) {
      throw new Error(
        "Goal, branch or workflow policy changed while preparing resume.",
      );
    }
    resumed = core.scheduler.resume(ctx, start);
    if (resumed) {
      try {
        prepared.onResumed?.();
      } catch {
        ctx.ui.notify(
          "Native resume succeeded, but its workflow observer failed.",
          "warning",
        );
      }
    }
    return resumed;
  } catch (error) {
    ctx.ui.notify(
      error instanceof Error ? error.message : "Workflow resume refused.",
      "warning",
    );
    return false;
  } finally {
    clearTimeout(timer);
    if (!resumed && !controller.signal.aborted && prepared?.ok) {
      await releasePreparation(prepared, ctx);
    }
  }
}

async function releasePreparation(
  prepared: Extract<GoalWorkflowResumePreparation, { ok: true }>,
  ctx: ExtensionContext,
) {
  try {
    await prepared.release();
  } catch {
    ctx.ui.notify("Workflow resume cleanup could not be confirmed.", "warning");
  }
}

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalCore } from "./goal-state.ts";

export const GOAL_WORKFLOW_BEFORE_TWEAK_EVENT =
  "pi-goal:before-workflow-tweak:v1";

export interface GoalWorkflowTweakRequest {
  readonly version: 1;
  readonly cwd: string;
  readonly sessionId: string;
  readonly goalId: string;
  readonly objective: string;
  reject(reason: string): void;
}

/** A synchronous, monotonic veto at the native draft commit boundary. */
export function workflowTweakRejection(
  core: GoalCore,
  ctx: ExtensionContext,
  goalId: string,
  objective: string,
): string | undefined {
  let reason: string | undefined;
  let collecting = true;
  try {
    core.pi.events?.emit(
      GOAL_WORKFLOW_BEFORE_TWEAK_EVENT,
      Object.freeze({
        version: 1,
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        goalId,
        objective,
        reject(message: string) {
          if (collecting) reason ??= message;
        },
      } satisfies GoalWorkflowTweakRequest),
    );
  } catch {
    return "Workflow could not confirm goal revision; no goal changes were applied.";
  } finally {
    collecting = false;
  }
  return reason;
}

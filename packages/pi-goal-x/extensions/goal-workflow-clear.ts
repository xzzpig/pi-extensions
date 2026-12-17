import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalCore } from "./goal-state.ts";
import {
  getGoalWorkflowControl,
  type GoalWorkflowIdentity,
} from "./goal-workflow-control.ts";

export const GOAL_WORKFLOW_CLEAR_VERSION = 1;
export const GOAL_WORKFLOW_BEFORE_NATIVE_CLEAR =
  "pi-goal:before-native-workflow-clear:v1";

export interface NativeGoalWorkflowClearEvent<Context = ExtensionContext> {
  readonly version: 1;
  readonly goalId: string;
  readonly ctx: Context;
  /** Claim synchronously; the work runs after the native confirmation. */
  prepare(beforeArchive: GoalWorkflowClearRequest["beforeArchive"]): void;
}

/** Route the native command through the same confirmed clear transaction. */
export function routeNativeGoalClear(
  core: GoalCore,
  ctx: ExtensionContext,
  goalId: string,
): Promise<boolean> | undefined {
  const handlers: GoalWorkflowClearRequest["beforeArchive"][] = [];
  const sessionId = ctx.sessionManager.getSessionId();
  let accepting = true;
  const event: NativeGoalWorkflowClearEvent = {
    version: 1,
    goalId,
    ctx,
    prepare(handler) {
      if (accepting) handlers.push(handler);
    },
  };
  try {
    core.pi.events?.emit(GOAL_WORKFLOW_BEFORE_NATIVE_CLEAR, event);
  } catch {
    ctx.ui.notify(
      "Workflow clear preparation failed; nothing was cleared.",
      "warning",
    );
    return Promise.resolve(false);
  } finally {
    accepting = false;
  }
  if (handlers.length === 0) return;
  const [beforeArchive] = handlers;
  const identity = getGoalWorkflowControl(sessionId)?.getIdentity();
  if (!beforeArchive || handlers.length !== 1 || identity?.goalId !== goalId) {
    ctx.ui.notify(
      "Could not confirm a single workflow and the original goal; nothing was cleared.",
      "warning",
    );
    return Promise.resolve(false);
  }
  return requestGoalWorkflowClear(sessionId, { identity, beforeArchive }).catch(
    (error) => {
      ctx.ui.notify(
        error instanceof Error
          ? error.message
          : "Workflow clear failed; nothing was cleared.",
        "warning",
      );
      return false;
    },
  );
}

export interface GoalWorkflowClearRequest {
  readonly identity: GoalWorkflowIdentity;
  /** Runs only after the user confirms the original Goal-X clear dialog. */
  beforeArchive(assertCurrent: () => void): Promise<boolean>;
}

export interface GoalWorkflowClearHooks {
  readonly assertCurrent: () => void;
  readonly beforeArchive: () => Promise<boolean>;
}

type Clear = (
  ctx: ExtensionContext,
  hooks: GoalWorkflowClearHooks,
) => Promise<boolean | void>;
type RequestClear = (request: GoalWorkflowClearRequest) => Promise<boolean>;
const key = Symbol.for("@xzzpig/pi-goal-x/workflow-clear/v1");

function registry(): Map<string, RequestClear> {
  const globals = globalThis as typeof globalThis & {
    [key]?: Map<string, RequestClear>;
  };
  return (globals[key] ??= new Map());
}

export function registerIdleWorkflowClear(sessionId: string): () => void {
  const refuse: RequestClear = async () => false;
  registry().set(sessionId, refuse);
  return () => {
    if (registry().get(sessionId) === refuse) registry().delete(sessionId);
  };
}

export async function requestGoalWorkflowClear(
  sessionId: string,
  request: GoalWorkflowClearRequest,
): Promise<boolean> {
  const run = registry().get(sessionId);
  if (!run)
    throw new Error("Goal-X clear control is not available in this session.");
  return run(request);
}

export function installGoalWorkflowClear(core: GoalCore, clear: Clear): void {
  let dispose: (() => void) | undefined;
  core.pi.on("session_start", (_event, ctx) => {
    dispose?.();
    const sessionId = ctx.sessionManager.getSessionId();
    let busy = false;
    const run: RequestClear = async ({ identity, beforeArchive }) => {
      if (busy) throw new Error("A bound Goal-X clear is already in progress.");
      const requested = Object.freeze({ ...identity });
      const prefix = ctx.sessionManager.getBranch().map(({ id }) => id);
      const control = getGoalWorkflowControl(sessionId);
      const assertCurrent = () => {
        const branch = ctx.sessionManager.getBranch();
        if (
          !ctx.isIdle() ||
          registry().get(sessionId) !== run ||
          ctx.sessionManager.getSessionId() !== sessionId ||
          !control ||
          control !== getGoalWorkflowControl(sessionId) ||
          !prefix.every((id, index) => branch[index]?.id === id) ||
          !isDeepStrictEqual(control.getIdentity(), requested) ||
          control.getSnapshot()?.turnBuffered !== false ||
          requested.status === "complete"
        ) {
          throw new Error(
            "The original focused Goal-X goal is not idle and unchanged; nothing was cleared.",
          );
        }
      };
      assertCurrent();
      busy = true;
      try {
        return (
          (await clear(ctx, {
            assertCurrent,
            beforeArchive: () => beforeArchive(assertCurrent),
          })) === true
        );
      } finally {
        busy = false;
      }
    };
    registry().set(sessionId, run);
    dispose = () => {
      if (registry().get(sessionId) === run) registry().delete(sessionId);
    };
  });
  core.pi.on("session_shutdown", () => dispose?.());
}

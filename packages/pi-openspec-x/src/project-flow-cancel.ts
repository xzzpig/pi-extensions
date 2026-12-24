import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  GoalWorkflowClearRequest,
  NativeGoalWorkflowClearEvent,
} from "@xzzpig/pi-goal-x/extensions/goal-workflow-clear.ts";
import {
  pickCancelStops,
  type CancelStopTarget,
} from "./cancel-stop-picker.ts";
import { registerCancelSubagentInventory } from "./cancel-subagent-inventory.ts";
import {
  loadGoalWorkflowPeerFacet,
  readGoalWorkflowService,
  readLogicalGoalSnapshot,
  describeError,
} from "./dependencies.ts";
import { projectRecords, type ProjectGoalBinding } from "./project-records.ts";
import {
  KEEP_WORKTREE,
  prepareGoalRollback,
  ROLLBACK_WORKTREE,
} from "./project-flow-rollback.ts";

const CLEAR_MODULE: string =
  "@xzzpig/pi-goal-x/extensions/goal-workflow-clear.ts";
type Inventory = ReturnType<typeof registerCancelSubagentInventory>;
const SKIP = "Skip this stop; continue clearing the goal";
const RETRY = "Retry this stop";
const PROCEED = "Clear and keep files without requesting stops";
const ABORT = "Keep the goal; abort cancel";

async function keepFiles(
  ctx: ExtensionContext,
  inventory: Inventory,
  assertCurrent: () => void,
) {
  let targets: CancelStopTarget[];
  try {
    const listing = await inventory.list(ctx);
    targets = listing.targets;
    if (listing.limited)
      ctx.ui.notify(
        "Some runs cannot be verified as current-session stop targets.",
        "warning",
      );
  } catch (error) {
    assertCurrent();
    const action = await ctx.ui.select(
      `Cannot confirm Subagents stop choices: ${describeError(error)}`,
      [ABORT, PROCEED],
    );
    assertCurrent();
    return action === PROCEED;
  }
  assertCurrent();
  const chosen = await pickCancelStops(ctx, targets);
  assertCurrent();
  if (!chosen) return false;
  for (const run of chosen) {
    if (!(await stopOrChoose(ctx, inventory, run, assertCurrent))) return false;
  }
  return true;
}

async function stopOrChoose(
  ctx: ExtensionContext,
  inventory: Inventory,
  run: CancelStopTarget,
  assertCurrent: () => void,
) {
  while (true) {
    assertCurrent();
    try {
      await inventory.stop(ctx, run, assertCurrent);
      ctx.ui.notify(
        `Stop requested for ${run.id}; termination not confirmed.`,
        "info",
      );
      return true;
    } catch (error) {
      assertCurrent();
      const choice = await ctx.ui.select(
        `Stop failed for ${run.id}: ${describeError(error)}`,
        [ABORT, RETRY, SKIP],
      );
      assertCurrent();
      if (choice === SKIP) return true;
      if (choice !== RETRY) return false;
    }
  }
}

async function chooseWorktreeAction(
  ctx: ExtensionContext,
  binding: ProjectGoalBinding,
  inventory: Inventory,
  assertCurrent: () => void,
) {
  assertCurrent();
  const choice = await ctx.ui.select(
    "What should happen to the goal's workspace changes?",
    [KEEP_WORKTREE, ROLLBACK_WORKTREE, ABORT],
  );
  assertCurrent();
  if (choice === KEEP_WORKTREE)
    return (await keepFiles(ctx, inventory, assertCurrent))
      ? "kept"
      : "aborted";
  if (choice === ROLLBACK_WORKTREE) {
    if (binding.successor) {
      const confirmed = await ctx.ui.confirm(
        "Roll back both implementations?",
        "This restores the execution baseline of the original goal and may undo changes made both before and after replanning.",
      );
      assertCurrent();
      if (!confirmed) return "aborted";
    }
    return prepareGoalRollback(ctx, binding.goalId, inventory, assertCurrent);
  }
  return "aborted";
}

export function registerProjectFlowCancel(
  pi: ExtensionAPI,
  prepareClear: (
    ctx: ExtensionContext,
    binding: ProjectGoalBinding,
  ) => {
    assertOwner(): void;
    beginClear?():
      | Promise<((committed: boolean) => Promise<void>) | undefined>
      | undefined;
    release(): Promise<boolean>;
  },
  inventory = registerCancelSubagentInventory(pi),
) {
  function prepare(
    ctx: ExtensionContext,
    binding: ProjectGoalBinding,
    explicit = false,
  ) {
    let finish: ((committed: boolean) => Promise<void>) | undefined;
    const sid = ctx.sessionManager.getSessionId();
    const records = projectRecords(ctx.cwd);
    const owner = prepareClear(ctx, binding);
    let worktree = "workspace files were kept";
    const beforeArchive: GoalWorkflowClearRequest["beforeArchive"] = async (
      assertNative,
    ) => {
      const assertBinding = () => {
        assertNative();
        if (
          ctx.sessionManager.getSessionId() !== sid ||
          !isDeepStrictEqual(records.readBinding(binding.goalId), binding)
        )
          throw new Error(
            "The original OpenSpec project binding changed; nothing was cleared.",
          );
      };
      const assertCurrent = () => {
        assertBinding();
        owner.assertOwner();
      };
      const result = await chooseWorktreeAction(
        ctx,
        binding,
        inventory,
        assertCurrent,
      );
      if (result === "aborted") return false;
      if (result === "rolled-back")
        worktree =
          "changes in the goal's execution window were backed up and rolled back";
      assertCurrent();
      if (explicit) finish = await owner.beginClear?.();
      if (!(await owner.release()))
        throw new Error(
          `Mode cleanup could not be confirmed; ${worktree}. The goal was not archived.`,
        );
      assertBinding();
      return true;
    };
    return {
      beforeArchive,
      result: () => worktree,
      finish: (committed: boolean) => finish?.(committed),
    };
  }

  pi.events.on("pi-goal:before-native-workflow-clear:v1", (raw) => {
    const event = raw as NativeGoalWorkflowClearEvent<ExtensionContext>;
    if (
      event?.version !== 1 ||
      !event.ctx ||
      typeof event.prepare !== "function"
    )
      return;
    try {
      const binding = projectRecords(event.ctx.cwd).readBinding(event.goalId);
      if (binding) event.prepare(prepare(event.ctx, binding).beforeArchive);
    } catch (error) {
      // Refuse even if notification fails, and report before the native dialog.
      event.prepare(async () => false);
      event.ctx.ui.notify(describeError(error), "error");
    }
  });

  return async (ctx: ExtensionContext, changeId?: string) => {
    if (!ctx.isIdle() || !ctx.hasUI)
      throw new Error("Cancel requires an idle session with confirmation UI.");
    const sid = ctx.sessionManager.getSessionId();
    const service = readGoalWorkflowService(
      await loadGoalWorkflowPeerFacet(),
      sid,
    );
    const { identity } = readLogicalGoalSnapshot(sid, service);
    const records = projectRecords(ctx.cwd);
    const binding = records.readBinding(identity.goalId);
    if (!binding || (changeId && binding.changeId !== changeId))
      throw new Error(
        "Focus the native Goal-X goal bound to this OpenSpec change before cancelling.",
      );
    const module = await import(CLEAR_MODULE);
    if (
      module.GOAL_WORKFLOW_CLEAR_VERSION !== 1 ||
      typeof module.requestGoalWorkflowClear !== "function"
    )
      throw new Error(
        "Goal-X does not provide the supported bound clear capability.",
      );
    const prepared = prepare(ctx, binding, true);
    const request: GoalWorkflowClearRequest = {
      identity,
      beforeArchive: prepared.beforeArchive,
    };
    let didArchive = false;
    try {
      didArchive = await module.requestGoalWorkflowClear(sid, request);
    } finally {
      await prepared.finish(didArchive);
    }
    return didArchive
      ? `Goal-X archived the goal for ${binding.changeId}; ${prepared.result()}.`
      : "Cancel did not clear the bound goal.";
  };
}

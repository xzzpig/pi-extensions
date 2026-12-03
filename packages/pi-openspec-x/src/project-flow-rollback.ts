import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { rollbackBoundGoal } from "@xzzpig/pi-goal-x/extensions/goal-workflow-rollback.ts";
import type { registerCancelSubagentInventory } from "./cancel-subagent-inventory.ts";
import { describeError } from "./dependencies.ts";

const ROLLBACK_MODULE: string =
  "@xzzpig/pi-goal-x/extensions/goal-workflow-rollback.ts";
export const KEEP_WORKTREE = "Keep workspace files and archive the goal";
export const ROLLBACK_WORKTREE =
  "Back up and roll back this goal's changes, then archive";
const ABORT = "Keep the goal; abort cancel";
const RETRY = "Retry rollback checks";

type Inventory = ReturnType<typeof registerCancelSubagentInventory>;

export async function prepareGoalRollback(
  ctx: ExtensionContext,
  goalId: string,
  inventory: Inventory,
  assertCurrent: () => void,
): Promise<"rolled-back" | "kept" | "aborted"> {
  // Retain accepted requests only within this dialog. Retry checks progress;
  // it does not issue a second request to a run already stopping.
  const requested = new Set<string>();
  while (true) {
    let reason: string;
    try {
      const module = await import(ROLLBACK_MODULE);
      if (typeof module.rollbackBoundGoal !== "function")
        throw new Error("Goal-X does not provide bound rollback.");
      const rollback: typeof rollbackBoundGoal = module.rollbackBoundGoal;
      const prep = await inventory.prepareRollback(ctx, assertCurrent);
      const targets = prep.targets.filter(({ id }) => !requested.has(id));
      if (targets.length) {
        const confirm = await ctx.ui.confirm(
          "Stop current-session runs for rollback?",
          `Rollback requires these runs to exit: ${targets.map(({ id }) => id).join(", ")}. No other session's run will be stopped.`,
        );
        prep.assertUnchanged();
        if (!confirm) return "aborted";
        for (const target of targets) {
          await inventory.stop(ctx, target, prep.assertUnchanged);
          requested.add(target.id);
        }
      }
      const result = await rollback(
        ctx,
        goalId,
        prep.assertUnchanged,
        prep.assertSettled,
      );
      if (result.ok) return "rolled-back";
      if (result.stage === "execution") {
        ctx.ui.notify(
          `Rollback execution did not finish. The goal was kept. Backup: ${result.backup ?? "unconfirmed"}. Confirmed changes: ${result.changed.join(", ") || "none"}. ${result.reason}`,
          "error",
        );
        return "aborted";
      }
      reason = result.reason;
    } catch (error) {
      reason = describeError(error);
    }
    assertCurrent();
    const choice = await ctx.ui.select(`Rollback did not start: ${reason}`, [
      ABORT,
      RETRY,
      KEEP_WORKTREE,
    ]);
    assertCurrent();
    if (choice === KEEP_WORKTREE) return "kept";
    if (choice !== RETRY) return "aborted";
  }
}

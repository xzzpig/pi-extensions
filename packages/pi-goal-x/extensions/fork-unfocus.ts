import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalCore } from "./goal-state.ts";
import { detailedSummary } from "./goal-format.ts";
import { otherOpenGoalCount, buildUnfocusedOpenGoalsSummary } from "./goal-pool.ts";

export function unfocusGoalCommand(core: GoalCore, ctx: ExtensionContext, assertCurrent?: () => void): void {
		const runtimeGoalId = core.state.goal?.id ?? core.runningGoalId ?? core.runtime.getCheckpointGoalId();
		core.reconcileFocusedGoalFromDisk(ctx);
		assertCurrent?.();
		const current = core.state.goal;
		const detachedGoalId = current?.id ?? runtimeGoalId;
		let wasBusy = false;
		try {
			wasBusy = !ctx.isIdle();
		} catch (error) {
			// Older/headless hosts may not expose idle state; default to not busy.
			void error;
		}
		if (detachedGoalId && wasBusy) core.runtime.markTurnStopped(detachedGoalId);
		core.focus.setFocus(null, ctx, "unfocused", { recordLedger: false });
		core.runningGoalId = null;
		core.runtime.setCheckpoint(null);
		core.runtime.clearPostCompactReminder();
		core.state.activeAudit?.cancel("Goal cleared during completion audit.");
		if (core.state.auditAbortController) core.state.auditAbortController.abort();
		if (detachedGoalId && wasBusy) {
			try {
				ctx.abort?.();
			} catch (error) {
				// Detaching focus must succeed even when the host cannot abort.
				void error;
			}
		}
		if (!current) {
			const openCount = otherOpenGoalCount(core.state.goalsById, null);
			ctx.ui.notify(openCount > 0 ? buildUnfocusedOpenGoalsSummary(openCount) : detailedSummary(null, core.loadedCommands), "info");
			return;
		}
		ctx.ui.notify(`Goal unfocused for this session. It remains open in .pi/goals: ${current.id}`, "info");
	}

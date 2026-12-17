import { extractVerifyCommand, isVerifyCommandTrusted, runVerifyCommand } from "./goal-verify-command.ts";
import { auditScopeExecutorGuidance, priorAuditExcerpt } from "./fork-audit-scope.ts";
import { checkGoalWorkflowGuards, workflowGuardRejection } from "./goal-workflow-guard.ts";
import { randomUUID } from "node:crypto";
import { createAuditLifecycle } from "./fork-audit-lifecycle.ts";
import { commitGoalCompletion } from "./goal-completion.ts";
import { goalStorageContext } from "./storage/goal-root.ts";
import { type AgentToolResult, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GOAL_AUDIT_ENTRY, detailedSummary,  goalDetails } from "./goal-format.ts";
import { goalModelAuditRejectionText } from "./goal-model-view.ts";
import { taskCompletionBlockWarning, validateGoalCompletion } from "./goal-policy.ts";
import { loadGoalSettings } from "./goal-settings.ts";
import { runGoalCompletionAuditor, appendAuditUsageEntry, type GoalAuditorResult } from "./goal-auditor.ts";
import { withAuditSupervisorHandoff } from "./goal-audit-supervisor-handoff.ts";
import { resolveAuditorAgent, appendAuditSupervisorUsageEntry, type GoalAuditorSessionHandle } from "./goal-auditor-delegation.ts";
import { loadGoalSettingsWithAuditorOverride } from "./goal-auditor-override.ts"; // [fork] S1: per-goal completion-auditor override
import { nowIso,  } from "./goal-record.ts";
import { latestEventsForGoal, latestSettledAuditorResultForGoal, goalRuntimeEvents, type GoalLedgerEvent } from "./goal-ledger.ts";
import { mergeGoalPromptFromDisk } from "./storage/goal-files.ts";
import { renderGoalChangeManifest } from "./goal-change-delta.ts";
import { showEscapeDialog, type EscapeDialogResult } from "./widgets/goal-escape-dialog.ts";
import type { GoalCore } from "./goal-state.ts";


import {

	auditorUsageLine,
	withAuditorUsage,
	withSupervisorUsage,
} from "./fork-audit-usage.ts";

// update_goal(complete) execution path: validates the completable state,
// runs the independent auditor (or the disabled/legacy-skip branches), and
// commits through the single completion transaction. The auditor derives the
// requirements from the objective and any verification contract and inspects
// actual workspace evidence. An optional completion_summary is forwarded as an
// UNTRUSTED executor claim — never evidence and never an approval bypass.
/**
 * Single outer return wrapper: every terminal branch of the completion flow goes
 * through here, so the coordination record is appended exactly once and a
 * question-free audit keeps the original object untouched.
 */
export async function runGoalCompletionFlow(
	core: GoalCore,
	ctx: ExtensionContext,
	completionSummary?: string,
): Promise<AgentToolResult<unknown>> {
	const auditStorage = goalStorageContext(ctx);
	let handoff: GoalAuditorResult["supervisorHandoff"];
	let auditGoalId: string | undefined;
	const result = await runGoalCompletionFlowInner(core, ctx, completionSummary, (auditor, goalId) => {
		handoff = auditor.supervisorHandoff;
		auditGoalId = goalId;
	});
	// Exactly one independent side-usage row per real terminal, and only when the
	// side channel actually spent something. It is billed to the ORIGINAL audit
	// target, so a focus change during the dialog cannot move the cost to another goal.
	if (handoff && handoff.usage.turns > 0 && auditGoalId) {
		appendAuditSupervisorUsageEntry(core, auditStorage, auditGoalId, handoff.records[0]?.requestId ?? "", handoff.usage);
	}
	return withAuditSupervisorHandoff(withSupervisorUsage(result, handoff?.usage), handoff);
}

async function runGoalCompletionFlowInner(
	core: GoalCore,
	ctx: ExtensionContext,
	completionSummary: string | undefined,
	onAuditorResult?: (auditor: GoalAuditorResult, goalId: string) => void,
): Promise<AgentToolResult<unknown>> {
 const flushError = core.goalService.flushForAudit(ctx);
 if (flushError) return {content: [{type: "text", text: flushError}], details: goalDetails(core.state.goal)};
	core.reconcileFocusedGoalFromDisk(ctx);

	// -- Completion --
	const completionGate = validateGoalCompletion({ goal: core.state.goal, runningGoalId: core.runningGoalId });
	if (!completionGate.ok) {
		return {
			content: [{ type: "text", text: completionGate.message }],
			details: goalDetails(core.state.goal),
		};
	}
	if (!core.state.goal) throw new Error("Goal disappeared during completion validation.");

	// Task gate: warn if blockCompletion is enabled and tasks remain pending
	const disableTasksSettings = loadGoalSettings(ctx.cwd).disableTasks;
	if (!disableTasksSettings) {
		const taskWarning = core.state.goal.taskList ? taskCompletionBlockWarning(core.state.goal.taskList) : null;
		if (taskWarning) {
			return {
				content: [{ type: "text", text: taskWarning }],
				details: goalDetails(core.state.goal),
			};
		}
	}

	let auditTarget = mergeGoalPromptFromDisk(ctx, core.state.goal);
	const completionFocus = core.state.focusToken(auditTarget.id);
	const workflowCheck = checkGoalWorkflowGuards(core, ctx, auditTarget.id, "before-audit");
	const decision = workflowCheck ? await workflowCheck : undefined;
	if (decision) {
		if (!decision.ok) return workflowGuardRejection(core, decision);
		if (!decision.stillCurrent()) return workflowGuardRejection(core, { ok: false, reason: "Workflow context changed before audit." });
	}
	const storage = goalStorageContext(ctx);
	const auditId = randomUUID();
	const append = (event: GoalLedgerEvent) => core.goalService.appendEvents(storage, [event], { immediate: true });
	const persistenceError = (): AgentToolResult<unknown> => ({ isError: true, content: [{ type: "text", text: "The audit outcome could not be persisted. The goal remains open; inspect the storage diagnostic and retry." }], details: goalDetails(core.state.goal), terminate: false });
	core.state.activeAudit?.cancel("A newer completion attempt replaced this audit.");
	// The request itself is best-effort; the subsequent audit start and outcome
	// records are mandatory before the goal can be completed.
	append({ type: "completion_requested", goalId: auditTarget.id, at: nowIso() });
	// [fork] S1: the goal's per-goal auditor override merges over the global
	// settings; without an override this returns the exact global settings.
	const settings = loadGoalSettingsWithAuditorOverride(ctx.cwd, auditTarget.id);
	const command = extractVerifyCommand(auditTarget.verificationContract);
	let verifyNote: string | undefined;
	if (command) {
		const reject = (text: string): AgentToolResult<unknown> => ({ isError: true, content: [{ type: "text", text }], details: goalDetails(core.state.goal), terminate: false });
		if (!isVerifyCommandTrusted(ctx.cwd, command)) return reject(`Completion blocked: confirm the verify command for ${ctx.cwd} via /goal-tweak before retrying: ${command}`);
		if (!core.state.isTokenCurrent(completionFocus)) return reject("Goal changed before verification.");
		const result = await runVerifyCommand(ctx.cwd, command);
		if (!core.state.isTokenCurrent(completionFocus) || (decision?.ok && !decision.stillCurrent())) return reject("Goal or workflow changed during verification.");
		if (!result.ok) return reject(`Verification ${result.timedOut ? "timed out" : `failed (exit ${result.exitCode})`}: ${command}\n${result.output}`);
		verifyNote = `Verification passed: ${command}. Untrusted output tail:\n${result.output}`;
	}
	const auditorSettings = settings.auditor;
	const auditorLabel = auditorSettings?.provider || auditorSettings?.model || auditorSettings?.thinkingLevel
		? `${auditorSettings?.agent ?? "goal-auditor"} (${auditorSettings?.provider ?? "default"}/${auditorSettings?.model ?? "default"}${auditorSettings?.thinkingLevel ? `:${auditorSettings.thinkingLevel}` : ""})`
		: (auditorSettings?.agent ?? "goal-auditor");

// Check if auditor is disabled per-goal (legacy persisted skipAuditor:true
// records remain readable and honored for compatibility; no model tool or
// task dialog creates new per-goal bypass state).
if (auditTarget.skipAuditor) {
	if (!append({ type: "audit_skipped", auditId, goalId: auditTarget.id, reason: "disabled", provider: auditorSettings?.provider, model: auditorSettings?.model, thinkingLevel: auditorSettings?.thinkingLevel, at: nowIso() })) return persistenceError();
	const committed = await commitGoalCompletion(core, ctx, {
		goal: auditTarget,
		completionFocus,
		auditSkippedReason: "per-goal auditor disabled",
	});
	if (committed.ok) {
		core.auditMessages.enqueue(ctx, {
			customType: GOAL_AUDIT_ENTRY,
			content: `Goal completed — per-goal auditor disabled.`,
			display: true,
			details: { phase: "skipped", goalId: auditTarget.id, auditor: auditorLabel },
		});
	}
	return committed;
}

// settings.auditor.disabled is an explicit user-owned setting: completion skips
// the auditor, records audit_skipped, and proceeds through the normal
// deferred-completion path. No model-side bypass flag is required.
if (auditorSettings?.disabled === true) {
	if (!append({ type: "audit_skipped", auditId, goalId: auditTarget.id, reason: "disabled", provider: auditorSettings?.provider, model: auditorSettings?.model, thinkingLevel: auditorSettings?.thinkingLevel, at: nowIso() })) return persistenceError();
	const committed = await commitGoalCompletion(core, ctx, {
		goal: auditTarget,
		completionFocus,
		auditSkippedReason: "auditor disabled in settings",
	});
	if (committed.ok) {
		core.auditMessages.enqueue(ctx, {
			customType: GOAL_AUDIT_ENTRY,
			content: `Goal completed — auditor disabled in settings.`,
			display: true,
			details: { phase: "skipped", goalId: auditTarget.id, auditor: auditorLabel },
		});
	}
	return committed;
}

	// Auditor is enabled — one owner-bound attempt and one terminal ledger event.
	let parkedSession: GoalAuditorSessionHandle | undefined;
	let parkedCancellation: Promise<GoalAuditorResult> | undefined;
	const cancelParked = (session: GoalAuditorSessionHandle) => parkedCancellation ??= Promise.resolve().then(() => session.cancel());
	const { run, settle } = createAuditLifecycle(core, storage, auditTarget.id, auditId, () => {
		if (parkedSession) void cancelParked(parkedSession).catch((error) => {
			console.error("[pi-goal] Failed to cancel the parked audit:", error instanceof Error ? error.message : String(error));
		});
	});
	const sessionOwner = core.sessionOwner;
	core.state.activeAudit = run;
	const current = () => core.state.activeAudit === run && core.state.isTokenCurrent(completionFocus) && run.phase !== "settled";
	try {
	if (!append({ type: "audit_started", auditId, goalId: auditTarget.id, provider: auditorSettings?.provider, model: auditorSettings?.model, thinkingLevel: auditorSettings?.thinkingLevel, at: nowIso() })) {
		run.cancel("Audit could not start because its ledger entry failed.");
		return persistenceError();
	}
	core.auditMessages.enqueue(ctx, {
		customType: GOAL_AUDIT_ENTRY,
		content: [
			"Auditor: I am starting the independent completion audit.",
			`Goal id: ${auditTarget.id}`,
			`Auditor model: ${auditorLabel}`,
		].filter((line): line is string => line !== undefined).join("\n"),
		display: true,
		details: { phase: "started", goalId: auditTarget.id, auditor: auditorLabel },
	});
	if (!core.state.isTokenCurrent(completionFocus)) {
		return core.state.cancelledResult("Goal completion", completionFocus);
	}
	// Set up the high-level dashboard before dispatching the delegated child.
	const auditStartedAt = Date.now();
	core.view.auditProgress = {
		recentOutput: [],
		phase: "running",
		elapsedMs: 0,
		auditorLabel,
	};
	// Start animation timer for the spinner in the auditor widget
	core.view.stopAuditAnimation();
	core.view.auditAnimationTimer = setInterval(() => {
		if (!core.view.auditProgress) {
			core.view.stopAuditAnimation();
			return;
		}
		core.view.auditProgress.elapsedMs = Date.now() - auditStartedAt;
		core.view.widgetRef.current?.invalidate();
	}, 80);
	core.view.auditAnimationTimer?.unref?.();

	// Create a dedicated AbortController for the audit so Escape can cancel the
	// exact structured-delegation attempt without touching other child runs.
	core.state.auditAbortController?.abort();
	const completionAuditController = run.controller;
	core.state.auditAbortController = completionAuditController;

	// P1-6: warm start — seed the auditor with the parent-rendered ledger tail
	// (recent lifecycle + task evidence) so it does not re-derive session facts.
	// auditor.warmContext: false skips the injection entirely.
	const ledger = goalRuntimeEvents(ctx, auditTarget.id);
	const warmTail = settings.auditor?.warmContext === false ? [] : latestEventsForGoal(ledger, auditTarget.id, 8);
	const previousAudit = latestSettledAuditorResultForGoal(ledger, auditTarget.id);
	let warmContext = warmTail.length > 0
		? `Recent goal events (from the shared ledger):\n${warmTail.map((e) => `- ${e.at} ${e.type}${"taskId" in e ? ` (task ${e.taskId})` : ""}${"evidence" in e && e.evidence ? ` evidence: ${e.evidence}` : ""}`).join("\n")}`
		: null;
	if (settings.auditor?.warmContext !== false && previousAudit?.verdict === "disapproved") warmContext = `${warmContext ?? ""}\nPrevious rejection (historical reference, not a requirement; verify only the confirmed scope): ${priorAuditExcerpt(previousAudit.report)}`;

	// Change manifest: a machine-collected index of what changed in this goal's
	// execution window, so the fresh-context auditor can aim its inspection
	// instead of re-deriving the change set. Best-effort by construction — with
	// no baseline (off, non-git, capture failed) this is null and the audit input
	// is exactly what it was before this feature. It is evidence about the
	// workspace, never a substitute for the executor claim's untrusted marking.
	const changeManifest = await renderGoalChangeManifest(ctx, auditTarget.id);
	if (!current()) return core.state.cancelledResult("Goal completion", completionFocus);

	let auditor: GoalAuditorResult;
	try {
		auditor = await (core.dependencies.runCompletionAuditor ?? runGoalCompletionAuditor)({
			ctx,
			events: core.pi.events,
			goal: auditTarget,
			detailedSummary: detailedSummary(auditTarget),
			completionSummary: completionSummary?.trim() || undefined,
			settings,
			warmContext: verifyNote ? `${warmContext ?? ""}\n${verifyNote}` : warmContext,
			changeManifest,
			// The parent's own thinking level is forwarded explicitly; the side channel
			// must inherit it instead of falling back to a constant.
			// Reply-time liveness: the target must still be the active, focused goal.
			// Focus loss already revokes through the lifecycle seam; this guards the active
			// status itself, which the pause/blocked path can change without a focus change.
			// The CAPTURED focus token is authoritative: a focus switch away and back, or any
			// revision bump, makes an in-flight answer stale even if id/status look the same.
			isGoalLive: () =>
				core.state.isTokenCurrent(completionFocus) &&
				core.state.goal?.id === auditTarget.id &&
				core.state.goal?.status === "active",
			getThinkingLevel: () =>
				typeof core.pi.getThinkingLevel === "function" ? core.pi.getThinkingLevel() : "off",
			signal: completionAuditController.signal,
			// Esc interrupts the audit without killing the child: the audit is
			// parked and the SAME delegated subagent resumes when the user chooses
			// to continue it (see the interrupted branch below).
			parkOnAbort: true,
			...(decision?.admitAudit ? { beforeAuditLaunch: (request) => current() && decision.admitAudit?.(request) === true } : {}),
			onProgress: (progress) => {
				if (!current() || run.phase !== "running") return;
				core.view.auditProgress = {
					...progress,
					auditorLabel,
					elapsedMs: Date.now() - auditStartedAt,
				};
				core.view.widgetRef.current?.invalidate();
			},
		});
	} catch (error) {
		auditor = {
			approved: false,
			disapproved: true,
			output: "",
			error: `Goal auditor failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		if (core.state.auditAbortController === completionAuditController) core.state.auditAbortController = null;
		if (core.state.activeAudit === run) core.view.stopAuditAnimation();
	}

	// A parked child has no final usage yet. Charge its terminal result once,
	// before the revision check, and never transfer spend to a replacement focus.
	const recordSpend = (result: GoalAuditorResult) => {
		if (result.interrupted) return;
		onAuditorResult?.(result, auditTarget.id);
		appendAuditUsageEntry(core, storage, auditTarget.id, result.usage);
		const usage = result.usage;
		const child = usage ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite : result.tokens ?? 0;
		const side = result.supervisorHandoff?.usage;
		const tokens = child + (side && side.turns > 0 ? side.tokens : 0);
		const before = core.state.goal;
		if (!before || !core.state.isTokenCurrent(completionFocus) || !Number.isSafeInteger(tokens) || tokens <= 0) return;
		core.progress.chargeTokens(ctx, tokens);
		const after = core.state.goal;
		if (after?.id === auditTarget.id && before.revision === auditTarget.revision) {
			auditTarget = { ...auditTarget, revision: after.revision };
		}
	};
	recordSpend(auditor);
	parkedSession = auditor.interrupted ? auditor.session : undefined;
	if (!current()) {
		if (parkedSession) {
			const cancelled = await cancelParked(parkedSession);
			recordSpend(cancelled);
			return withAuditorUsage(core.state.cancelledResult("Goal completion", completionFocus), cancelled.usage);
		}
		return withAuditorUsage(core.state.cancelledResult("Goal completion", completionFocus), auditor.usage);
	}

	// Escape parked the audit: the delegated child is still running and the
	// attempt's terminal result is captured. Ask the user whether to finish the
	// audit with the SAME subagent or complete without it; the child is only
	// cancelled when the user opts out (or focus moved on).
	if (auditor.interrupted && auditor.session) {
		core.view.auditProgress = null;
		core.view.widgetRef.current?.invalidate();
		core.updateUI(ctx);

		core.state.enterModal();
		let userChoice: EscapeDialogResult;
		try {
			userChoice = await showEscapeDialog(ctx, auditTarget.objective);
		} finally {
			if (core.sessionOwner === sessionOwner) core.state.exitModal();
		}
		// Consume the transient abort state recorded by the low-level callback.
		core.state.auditAborted = false;
		if (!current()) {
			// Focus moved on while the dialog was open: kill the parked child so it
			// does not keep running unattended, then return the focus result.
			const cancelled = await cancelParked(auditor.session);
			// The cancelled attempt is terminal: its coordination record and side
			// usage belong to THIS audit target, never to whatever goal is focused now.
			recordSpend(cancelled);
			return withAuditorUsage(core.state.cancelledResult("Goal completion", completionFocus), cancelled.usage);
		}

		if (userChoice === "complete_without_audit") {
			// The child was kept alive across the dialog; cancel it now.
			const cancelled = await cancelParked(auditor.session);
			recordSpend(cancelled);
			// The one canonical ledger outcome must be durable before reporting completion.
			if (!settle({ type: "audit_skipped", auditId, goalId: auditTarget.id, reason: "user_aborted", provider: auditorSettings?.provider, model: auditorSettings?.model, thinkingLevel: auditorSettings?.thinkingLevel, at: nowIso() })) return withAuditorUsage(persistenceError(), cancelled.usage);
			// ── Mark complete without audit ────────────────────────────
			// Deferred archival: set goal complete in memory + write the active file
			// WITHOUT archiving; archival happens at turn_end so the agent can
			// recognise the skipped audit before the goal is archived.
			const committed = await commitGoalCompletion(core, ctx, {
				goal: auditTarget,
				completionFocus,
				auditSkippedReason: "auditor bypassed (user pressed Escape during audit)",
				terminate: false,
				trailing: ["The goal is complete. Provide a final summary of what was accomplished."],
			});
			if (committed.ok) {
				core.auditMessages.enqueue(ctx, {
					customType: GOAL_AUDIT_ENTRY,
					content: `Goal completed — user bypassed audit via Escape.`,
					display: true,
					details: { phase: "skipped", goalId: auditTarget.id, auditor: auditorLabel },
				});
			}
			return withAuditorUsage(committed, cancelled.usage);
		}

		// ── Continue audit with the SAME delegated subagent ─────────────
		// Re-arm the audit display, then keep waiting on the original attempt.
		// Its verdict drives the shared approve/disapprove handling below.
		run.phase = "running";
		const resumedAt = Date.now();
		core.view.auditProgress = {
			recentOutput: [],
			phase: "running",
			elapsedMs: 0,
			auditorLabel,
		};
		core.view.stopAuditAnimation();
		core.view.auditAnimationTimer = setInterval(() => {
			if (!core.view.auditProgress) {
				core.view.stopAuditAnimation();
				return;
			}
			core.view.auditProgress.elapsedMs = Date.now() - resumedAt;
			core.view.widgetRef.current?.invalidate();
		}, 80);
		core.view.auditAnimationTimer?.unref?.();
		try {
			auditor = await auditor.session.resume();
		} catch (error) {
			auditor = {
				approved: false,
				disapproved: true,
				output: "",
				error: `Goal auditor failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
			};
		} finally {
			core.view.stopAuditAnimation();
		}
		// The resumed attempt is terminal: account its spend, then re-check focus
		// (it may have moved while the resumed audit was running) before verdicts.
		recordSpend(auditor);
		if (!current()) {
			core.view.auditProgress = null;
			core.view.widgetRef.current?.invalidate();
			return withAuditorUsage(core.state.cancelledResult("Goal completion", completionFocus), auditor.usage);
		}
	} else if (auditor.error === "Auditor aborted.") {
		// Non-parkable fallback (e.g. a dependency stub that resolved the audit
		// with the sentinel error but no interrupted session): show the same
		// dialog; "continue" keeps the goal active without a resumed audit.
		core.view.auditProgress = null;
		core.view.widgetRef.current?.invalidate();
		core.updateUI(ctx);

		core.state.enterModal();
		let userChoice: EscapeDialogResult;
		try {
			userChoice = await showEscapeDialog(ctx, auditTarget.objective);
		} finally {
			if (core.sessionOwner === sessionOwner) core.state.exitModal();
		}
		// Consume the transient abort state recorded by the low-level callback.
		core.state.auditAborted = false;
		if (!current()) {
			return withAuditorUsage(core.state.cancelledResult("Goal completion", completionFocus), auditor.usage);
		}

		if (userChoice === "complete_without_audit") {
			// The one canonical ledger outcome must be durable before reporting completion.
			if (!settle({ type: "audit_skipped", auditId, goalId: auditTarget.id, reason: "user_aborted", provider: auditorSettings?.provider, model: auditorSettings?.model, thinkingLevel: auditorSettings?.thinkingLevel, at: nowIso() })) return withAuditorUsage(persistenceError(), auditor.usage);
			// ── Mark complete without audit ────────────────────────────
			// Deferred archival: set goal complete in memory + write the active file
			// WITHOUT archiving; archival happens at turn_end so the agent can
			// recognise the skipped audit before the goal is archived.
			const committed = await commitGoalCompletion(core, ctx, {
				goal: auditTarget,
				completionFocus,
				auditSkippedReason: "auditor bypassed (user pressed Escape during audit)",
				terminate: false,
				trailing: ["The goal is complete. Provide a final summary of what was accomplished."],
			});
			if (committed.ok) {
				core.auditMessages.enqueue(ctx, {
					customType: GOAL_AUDIT_ENTRY,
					content: `Goal completed — user bypassed audit via Escape.`,
					display: true,
					details: { phase: "skipped", goalId: auditTarget.id, auditor: auditorLabel },
				});
			}
			return withAuditorUsage(committed, auditor.usage);
		}
		if (!settle({ type: "audit_result", auditId, goalId: auditTarget.id, verdict: "error", report: "Audit aborted — the goal remains active and work continues.", at: nowIso() })) return withAuditorUsage(persistenceError(), auditor.usage);
		// ── Continue working ────────────────────────────────────────
		// The goal stays active: no pause, no stop marker, no skip event.
		core.view.widgetRef.current?.invalidate();
		core.updateUI(ctx);
		return withAuditorUsage({
			content: [{ type: "text", text: "Audit aborted — the goal remains active and work continues." }],
			details: goalDetails(auditTarget),
		}, auditor.usage);
	}

	// Show final audit output briefly before clearing
	if (core.view.auditProgress && auditor.output) {
		const outputLines = auditor.output.split("\n").slice(0, 8);
		core.view.auditProgress = {
			...core.view.auditProgress,
			phase: "done",
			recentOutput: outputLines,
			elapsedMs: Date.now() - auditStartedAt,
		};
		core.view.widgetRef.current?.invalidate();
	}
	// A terminal result is claimed once against the original owner's ledger.
	const verdict = auditor.approved ? "approved" : auditor.error ? "error" : "disapproved" as const;
	if (!settle({ type: "audit_result", auditId, goalId: auditTarget.id, verdict, report: auditor.output || auditor.error || "Auditor produced no output.", at: nowIso() })) return withAuditorUsage(persistenceError(), auditor.usage);
	if (!auditor.approved) {
		// Clear auditor progress to restore normal widget state, then show the
		// §15.4 result card briefly so the required next work is visible before
		// the normal dashboard returns (the goal stays open).
		core.view.auditProgress = null;
		core.view.setAuditResult(auditor.error ? "error" : "disapproved", auditor.output || "Auditor produced no output.");
		core.view.widgetRef.current?.invalidate();
		const rejectionText = [
			"Goal audit rejected.",
			"",
			"Goal completion rejected by independent auditor.",
			auditor.model ? `Auditor model: ${auditor.model}${auditor.thinkingLevel ? `:${auditor.thinkingLevel}` : ""}` : undefined,
			auditor.error ? `Auditor error: ${auditor.error}` : undefined,
			auditorUsageLine(auditor.usage),
			"",
			auditor.output || "Auditor produced no approval marker.",
			// Operator-configured closing note (settings auditor.feedbackNotes):
			// fixed guidance the executor receives alongside every rejection.
			...(settings.auditor?.feedbackNotes ? ["", "Operator note:", settings.auditor.feedbackNotes] : []),
		].filter((line): line is string => line !== undefined).join("\n");
		core.auditMessages.enqueue(ctx, {
			customType: GOAL_AUDIT_ENTRY,
			content: rejectionText,
			display: true,
			details: { phase: "rejected", goalId: auditTarget.id, auditor: auditor.model },
		});
		return withAuditorUsage({
			content: [{ type: "text", text: auditor.error ? goalModelAuditRejectionText(rejectionText) : goalModelAuditRejectionText(rejectionText).replace("Goal audit rejected.\n", `Goal audit rejected.\n\n${auditScopeExecutorGuidance(core.loadedCommands)}\n`) }],
			details: goalDetails(core.state.goal),
		}, auditor.usage);
	}
	const approvalText = [
		"Auditor: I approve this completion claim.",
		auditor.model ? `Auditor model: ${auditor.model}${auditor.thinkingLevel ? `:${auditor.thinkingLevel}` : ""}` : undefined,
		auditorUsageLine(auditor.usage),
		"",
		auditor.output || "Auditor approved completion.",
	].filter((line): line is string => line !== undefined).join("\n");
	core.auditMessages.enqueue(ctx, {
		customType: GOAL_AUDIT_ENTRY,
		content: approvalText,
		display: true,
		details: { phase: "approved", goalId: auditTarget.id, auditor: auditor.model },
	});
	// §15.4: the approval card shows during the deferred archival window.
	core.view.setAuditResult("approved", auditor.output || "Auditor approved completion.");
	// Account for any remaining elapsed time.
	// Deferred archival happens inside commitGoalCompletion; archival occurs at
	// turn_end so the agent can see the auditor approval before the goal is
	// archived.
	return withAuditorUsage(await commitGoalCompletion(core, ctx, {
		goal: auditTarget,
		completionFocus,
		auditorReport: auditor.output,
		auditApproval: { auditId, agent: resolveAuditorAgent(settings) },
	}), auditor.usage);
	} finally {
		if (run.phase !== "settled") run.cancel("Completion audit ended without a terminal result.");
	}
}

import { TweakReview, withTweakReview, renderTweakReview, renderTweakCall } from "./goal-tweak-review.ts";
import { commandHint, commandInstructions } from "./goal-controls.ts";
import { Type } from "typebox";
import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { extractVerificationContract } from "./goal-contract.ts";
import { buildDraftConfirmationText, buildProposalSummary, buildTweakConfirmationText, goalDraftingPrompt, type GoalDraftingFocus } from "./goal-draft.ts";
import { renderConfirmationTasks } from "./goal-task-confirmation.ts";
import { deriveTasksFromObjective } from "./goal-task-derive.ts";
import { goalDetails, renderGoalResult } from "./goal-format.ts";
import { validateDraftParams } from "./fork-goal-draft-validation.ts";
import { readAuthoritativeGoal } from "./fork-goal-authority.ts";
import { budgetReached } from "./goal-accounting.ts";
import { buildGoalCreatedReport, formatGoalBudget } from "./goal-policy.ts";
import { loadGoalSettings } from "./goal-settings.ts";
import { TWEAK_PARAM_SCHEMA } from "./goal-agent-tweak.ts";
import { createAgentTweakPorts, prepareAgentTweak } from "./fork-agent-tweak-orchestration.ts";
import { checkAgentDecision, projectLockedTweak, handleDraftDecision, awaitProposalDecision, commitAgentTweakDecision, decisionRejectedText, rejectDecision } from "./fork-agent-tweak-decision.ts";
import { DIALOG_UNAVAILABLE_HINT, proposalDialogFailureMessage, shouldAutoConfirmProposal, showProposalDialog, type ProposalDecision } from "./goal-questionnaire.ts";
import { nowIso, type GoalRecord, type GoalTaskList } from "./goal-record.ts";
import type { GoalCore } from "./goal-state.ts";
import { convertFlatTasks, countTasks, type FlatTaskInput } from "./goal-task-tools.ts";
import { PROPOSE_DRAFT_TOOL_NAME } from "./goal-tool-names.ts";
import { workflowTweakRejection } from "./goal-workflow-tweak.ts";

export type GoalDraftMode = GoalDraftingFocus | "tweak";

export const DRAFT_ENTRY = "pi-goal-draft";
export const DRAFT_ENTRY_VERSION = 1;

/**
 * Branch-local durable draft session, persisted through custom session entries
 * so an unconfirmed draft survives compaction and tree navigation. It is never
 * a project goal file or ledger event.
 */
export interface GoalDraftSession {
	version: 1;
	mode: GoalDraftMode;
	seed: string;
	targetGoalId?: string;
	startedAt: string;
	auditorEnabled: boolean;
	/** Why an autonomous agent proposed this revision; absent for user-initiated tweaks. */
	reason?: string;
	/** True when this draft was created by an agent-initiated tweak proposal. */
	agentInitiated?: boolean;
	/** Tombstone marker: set when the draft is cancelled, confirmed, or replaced. */
	clearedAt?: string;
}

export interface ActiveGoalDraft {
	mode: GoalDraftMode;
	originalTopic: string;
	targetGoalId?: string;
	startedAt: string;
	auditorEnabled: boolean;
	/** Why an autonomous agent proposed this revision; absent for user-initiated tweaks. */
	reason?: string;
	/** True when this draft was created by an agent-initiated tweak proposal. */
	agentInitiated?: boolean;
}

const activeDrafts = new WeakMap<GoalCore, ActiveGoalDraft>();

function activeDraft(core: GoalCore): ActiveGoalDraft | undefined { return activeDrafts.get(core); }

export function hasActiveDraft(core: GoalCore): boolean { return activeDraft(core) !== undefined; }

function draftSessionEntry(core: GoalCore, session: GoalDraftSession): void {
	try {
		core.pi.appendEntry(DRAFT_ENTRY, session);
	} catch {
		// Draft-session entry append is best-effort; a failed append must not break drafting.
	}
}

export function clearGoalDrafting(core: GoalCore, ctx: ExtensionContext): void {
	if (!activeDrafts.has(core)) return;
	const existing = activeDrafts.get(core)!;
	activeDrafts.delete(core);
	core.goalDraftActive = false;
	// Tombstone the durable entry: the last entry wins on rehydration.
	draftSessionEntry(core, { version: 1, mode: existing.mode, seed: existing.originalTopic, targetGoalId: existing.targetGoalId, startedAt: existing.startedAt, auditorEnabled: existing.auditorEnabled, clearedAt: nowIso() });
	void ctx;
}

/**
 * Rehydrate a durable draft on session_start / session_tree. Restores the
 * transient drafting profile only for a valid, un-cleared draft whose tweak
 * target still matches the focused goal; stale tweak drafts are tombstoned.
 */
export function rehydrateDraft(core: GoalCore, ctx: ExtensionContext): void {
	activeDrafts.delete(core);
	let session: GoalDraftSession | null = null;
	try {
		const entries = ctx.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type === "custom" && entry.customType === DRAFT_ENTRY) {
				session = entry.data as GoalDraftSession;
				break;
			}
		}
	} catch {
		session = null;
	}
	if (!session || session.version !== DRAFT_ENTRY_VERSION || session.clearedAt) {
		// No durable draft: make sure a previous drafting state is not left
		// active (e.g. after a stale entry or an interrupted session). The tool
		// surface is constant now — no profile restore needed.
		core.goalDraftActive = false;
		return;
	}
	if (session.mode === "tweak") {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (!core.state.goal || core.state.goal.id !== session.targetGoalId) {
			// The tweak target is gone or no longer focused — the draft is stale.
			draftSessionEntry(core, { ...session, clearedAt: nowIso() });
			ctx.ui.notify("The goal tweak draft is stale (its target goal changed); it was discarded.", "warning");
			core.goalDraftActive = false;
			return;
		}
	}
	activeDrafts.set(core, { mode: session.mode, originalTopic: session.seed, targetGoalId: session.targetGoalId, startedAt: session.startedAt, auditorEnabled: session.auditorEnabled, ...(session.reason ? { reason: session.reason } : {}), ...(session.agentInitiated ? { agentInitiated: true } : {}) });
	core.goalDraftActive = true;
}

async function awaitDraftChoice(core: GoalCore, ctx: ExtensionContext, label: string): Promise<"resume" | "replace" | "cancel"> {
	void core;
	const choices = ["Resume the existing draft", "Replace it with a new draft", "Cancel"];
	core.enterGoalModal();
	try {
		const selected = await ctx.ui.select(`A ${label.toLowerCase()} is already active`, choices);
		if (!selected || selected === choices[0]!) return "resume";
		if (selected === choices[2]) return "cancel";
		return "replace";
	} finally {
		core.exitGoalModal();
	}
}

export async function startGoalDrafting(core: GoalCore, ctx: ExtensionContext, mode: GoalDraftMode, topic: string, targetGoal?: GoalRecord): Promise<void> {
	const trimmed = topic.trim();
	const label = mode === "sisyphus" ? "Sisyphus draft" : mode === "tweak" ? "Goal tweak draft" : "Goal draft";
	// A second draft must never silently discard the first.
	if (activeDraft(core)) {
		const choice = ctx.hasUI
			? await awaitDraftChoice(core, ctx, label)
			: "replace"; // headless: explicit new intent wins, but not silently (notified)
		if (choice === "resume") {
			ctx.ui.notify(commandInstructions("A draft is already active; resuming it. Use /goal-cancel to discard it.", core.loadedCommands), "info");
			return;
		}
		if (choice === "cancel") {
			ctx.ui.notify("Draft start cancelled; the existing draft stays active.", "info");
			return;
		}
		ctx.ui.notify("Replacing the active draft with a new " + label.toLowerCase() + ".", "warning");
		clearGoalDrafting(core, ctx);
	}
	const startedAt = nowIso();
	// §tweak-persist: a tweak confirmation defaults to the target goal's
	// persisted per-goal auditor setting (skipAuditor); the global `auditor
	// disabled` setting is only the fallback when the goal has no per-goal
	// value. Confirming a tweak must never silently re-enable or disable the
	// auditor the user chose when the goal was created.
	const auditorEnabled = mode === "tweak"
		? !(targetGoal?.skipAuditor ?? (loadGoalSettings(ctx.cwd).auditor?.disabled === true))
		: loadGoalSettings(ctx.cwd).auditor?.disabled !== true;
	activeDrafts.set(core, { mode, originalTopic: trimmed, targetGoalId: targetGoal?.id, startedAt, auditorEnabled });
	core.goalDraftActive = true;
	draftSessionEntry(core, { version: 1, mode, seed: trimmed, targetGoalId: targetGoal?.id, startedAt, auditorEnabled });
	core.clearContinuationState();
	core.clearActiveAccounting();
	ctx.ui.notify(label + " started" + (trimmed ? ": " + trimmed.slice(0, 60) : "") + ". The agent will clarify, propose a goal and tasks where useful, then ask you to confirm.", "info");
	const prompt = mode === "tweak" ? [
		"[GOAL TWEAK DRAFT]",
		"The user wants to revise the focused persistent goal. Discuss requirements as needed; do not edit files or start substantive work.",
		"Propose the complete revised objective with propose_goal_draft. Preserve the current goal mode. Include a complete flat task list when the revision changes a decomposable plan; omit tasks to retain the current list.",
		"For budget-only changes preserve the objective, tasks, mode and auditor. token_budget: positive integer sets the total lifetime limit; null removes it; omit to retain it. Change budgets only when requested. Do not add clarification steps when the request is clear.",
		formatGoalBudget(targetGoal?.tokenBudget),
		"Current objective:", targetGoal?.objective ?? "(goal no longer available)",
		"User request:", trimmed || "(ask what they want to change)",
	].join("\n") : goalDraftingPrompt(trimmed, mode, core.loadedCommands);
	try {
		core.pi.sendUserMessage(prompt, { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
	} catch (err) {
		clearGoalDrafting(core, ctx);
		ctx.ui.notify("Could not start " + label.toLowerCase() + ": " + (err instanceof Error ? err.message : String(err)), "error");
	}
}

function proposedTaskList(core: GoalCore, ctx: ExtensionContext, tasks: FlatTaskInput[] | undefined, blockCompletion: boolean | undefined): { ok: true; value?: GoalTaskList } | { ok: false; message: string } {
	if (tasks === undefined) return { ok: true };
	if (!core.tasksEnabled) return { ok: false, message: "Task lists are disabled by settings; omit tasks from this proposal." };
	const converted = convertFlatTasks(tasks, { maxSubtaskDepth: loadGoalSettings(ctx.cwd).subtaskDepth ?? 1 });
	if (!converted.ok) return converted;
	return { ok: true, value: { tasks: converted.tasks, blockCompletion: blockCompletion === true, proposedAt: nowIso() } };
}

export function proposalText(draft: ActiveGoalDraft, objective: string, autoContinue: boolean, taskList: GoalTaskList | undefined, current?: GoalRecord, tokenBudget?: number | null): string {
	const base = draft.mode === "tweak" && current
		? buildTweakConfirmationText({ currentObjective: current.objective, newObjective: objective, changeSummary: draft.originalTopic || "Goal revised through guided drafting.", sisyphus: current.sisyphus, tasks: taskList?.tasks })
		: buildDraftConfirmationText({ focus: draft.mode === "sisyphus" ? "sisyphus" : "goal", originalTopic: draft.originalTopic, objective, autoContinue });
	// The task list is always shown exactly once in a proposal: explicitly
	// proposed tasks, or (new drafts) tasks derived from the RAW objective, or
	// (tweaks) the current goal's list when it is retained unchanged. Deriving
	// from the boxed base text would never match: formatPrefixedLines prefixes
	// every objective line with "│   " so checklist/ordered markers are hidden.
	let tasksText = "";
	if (draft.mode === "tweak") {
		// buildTweakConfirmationText already renders explicit tasks exactly once
		// inside its ┌─ TASKS ─┐ box; never append a second render. When no
		// explicit list is proposed the current list is retained on apply
		// (taskResult.value ?? goal.taskList), so preview it for confirmation.
		if (!taskList && current?.taskList && current.taskList.tasks.length > 0) {
			tasksText = "\n\nCurrent task list (retained unchanged):\n" + renderConfirmationTasks(current.taskList.tasks, 0).join("\n");
		}
	} else if (taskList && taskList.tasks.length > 0) {
		tasksText = "\n\nTasks proposed for confirmation:\n" + renderConfirmationTasks(taskList.tasks, 0).join("\n");
	} else {
		// §single-task-set: the derived preview must derive from the SAME
		// objective text the apply path persists (extracted — the Verification
		// contract line removed), so shown == persisted.
		const derived = deriveTasksFromObjective(extractVerificationContract(objective).objective);
		if (derived && derived.length > 0) {
			tasksText = "\n\nTasks derived from the objective (confirm or ask the agent to adjust):\n" + renderConfirmationTasks(derived, 0).join("\n");
		}
	}
	return `${draft.mode === "tweak" ? `Current ${formatGoalBudget(current?.tokenBudget)}\nProposed ${formatGoalBudget(tokenBudget === undefined ? current?.tokenBudget : tokenBudget ?? undefined)}` : formatGoalBudget(tokenBudget ?? undefined)}\n\n${base}${tasksText}`;
}

function flatTaskSchema() {
	return Type.Array(Type.Object({
		id: Type.String({ description: "Short stable slug, for example task-1." }),
		title: Type.String({ description: "Human-readable task title." }),
		parent_id: Type.Optional(Type.String({ description: "Optional parent task id in this proposal." })),
		verification_contract: Type.Optional(Type.String({ description: "Evidence required for this task." })),
		lightweight_subtasks: Type.Optional(Type.Boolean({ description: "True only for a task with lightweight children." })),
	}), { description: "Flat parent-linked task tree to confirm with the goal." });
}

export function registerDraftingTools(core: GoalCore): void {
	const { pi } = core;
	pi.registerTool(defineTool({
		name: PROPOSE_DRAFT_TOOL_NAME,
		label: "Propose Goal Draft",
		description: "Present the drafted objective and agent-selected task plan for explicit user confirmation.",
		promptSnippet: "Confirm the proposed goal and any useful task tree in one dialog.",
		promptGuidelines: [
			commandInstructions("Use only during a /goal, /sisyphus, or /goal-tweak guided draft; a running goal may instead pass explicit tweak={goal_id, reason} to propose a revision.", core.loadedCommands),
			"You MAY submit a tweak proposal for the current active goal when the objective or acceptance criteria are no longer suitable. Provide the full revised objective and a non-empty reason; never apply the revision directly. Do not propose a tweak just to update task progress, and do not change a budget unless the user requested it. If the user cancels the tweak, keep the current objective and do not immediately re-propose the same revision.",
			"Clarify ambiguity before proposing. Include tasks when the work naturally decomposes into trackable milestones; omit them for genuinely simple work.",
			"Set token_budget only when the user explicitly asked for a token budget or a spend limit. Never invent, estimate, or infer one from the objective's size; omitting it creates a goal with no budget.",
			"Confirmation creates or revises the goal atomically. Continue Chatting leaves drafting active for refinement.",
		],
		parameters: Type.Object({
			objective: Type.String({ description: "Complete proposed objective; preserve it exactly for budget-only tweaks." }),
			token_budget: Type.Optional(Type.Union([Type.Integer({minimum: 1}), Type.Null()], {description: "Only on user request: positive whole-token lifetime limit; null removes it. Omit to retain the current tweak budget or create without one."})),
			auto_continue: Type.Optional(Type.Boolean({ description: "Defaults to true." })),
			sisyphus: Type.Optional(Type.Boolean({ description: "Must match the user-selected goal mode." })),
			tasks: Type.Optional(flatTaskSchema()),
			block_completion: Type.Optional(Type.Boolean({ description: "Require task completion before goal completion." })),
			tweak: Type.Optional(TWEAK_PARAM_SCHEMA),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		async execute(_id, params, _signal, _update, ctx) {
			return withTweakReview(async () => {
			if (_signal?.aborted && (params.tweak !== undefined || activeDraft(core)?.agentInitiated)) return { isError: true, content: [{ type: "text", text: "Goal proposal was aborted; no goal was changed." }], details: goalDetails(core.state.goal) };
			// Fork-only authority: reconcile from disk, validate and build a LOCAL
			// proposal. No draft/runtime state changes before the user decides.
			const ports = createAgentTweakPorts(core, ctx, () => activeDraft(core), () => validateDraftParams({
				rawObjective: () => params.objective,
				tokenBudget: () => params.token_budget,
				tasks: () => params.tasks,
				blockCompletion: () => params.block_completion,
				sisyphus: () => params.sisyphus,
				mode: () => activeDraft(core)?.mode,
				convertTasks: (tasks, blockCompletion) => proposedTaskList(core, ctx, tasks, blockCompletion),
			}, ctx, params.tweak !== undefined || activeDraft(core)?.agentInitiated === true), params.tweak);
			const decisionPorts = {
				activeDraft: () => activeDraft(core),
				setActive: (active: boolean) => { core.goalDraftActive = active; },
				setDraft: (draft: ActiveGoalDraft) => activeDrafts.set(core, draft),
				persistSession: (session: GoalDraftSession) => draftSessionEntry(core, session),
				clearDraft: () => clearGoalDrafting(core, ctx),
			};
			const prepared = prepareAgentTweak({ tweak: params.tweak }, ports, ctx);
			if (prepared.kind === "reject") return { content: [{ type: "text", text: prepared.message }], details: goalDetails(core.state.goal) };
			if (_signal?.aborted && prepared.draft.agentInitiated) return { isError: true, content: [{ type: "text", text: "Goal proposal was aborted; no goal was changed." }], details: goalDetails(core.state.goal) };
			const registered = prepared.registered;
			let draft = prepared.draft;
			const objective = prepared.objective;
			const taskResult = prepared.taskResult;
			const expectedSisyphus = draft.mode === "sisyphus";
			// Disk reconciliation already happened before admission. Re-check that
			// the target still matches after all validation before registering.
			// The review baseline is the authoritative target returned by prepare,
			// never the cache-merged in-memory goal (which can hide budget/tasks).
			const target = draft.mode === "tweak" ? (prepared.target ?? core.state.goal) : undefined;
			if (draft.mode === "tweak" && (!target || target.id !== draft.targetGoalId)) return { content: [{ type: "text", text: commandInstructions("The goal changed while drafting; review it and start /goal-tweak again.", core.loadedCommands) }], details: goalDetails(core.state.goal) };
			if (target?.status === "complete") return {content: [{type: "text", text: "Completed goals cannot be tweaked."}], details: goalDetails(target)};
			const proposalToken = target ? core.focusedOperationToken(target.id) : undefined;
			const proposalRevision = target?.revision ?? 0;
			const review = target ? new TweakReview(ctx, target, objective, taskResult.value, params.token_budget, draft.auditorEnabled, draft.reason, draft.agentInitiated === true) : undefined;
			const proposedBudget = params.token_budget === undefined ? target?.tokenBudget : params.token_budget ?? undefined;
			const budgetSummary = target ? `Current ${formatGoalBudget(target.tokenBudget)}\nProposed ${formatGoalBudget(proposedBudget)}` : formatGoalBudget(proposedBudget);
			let confirmation: { decision: ProposalDecision; auditorEnabled: boolean; unavailable: boolean; feedback?: string };
			if (shouldAutoConfirmProposal({ hasUI: ctx.hasUI, autoConfirmEnv: process.env.PI_GOAL_AUTO_CONFIRM })) {
				confirmation = { decision: "confirm" as const, auditorEnabled: draft.auditorEnabled, unavailable: false };
			} else {
				core.enterGoalModal();
				try {
					confirmation = await awaitProposalDecision(review ? review.confirm(draft.agentInitiated ? _signal : undefined) : showProposalDialog(ctx, proposalText(draft, objective, params.auto_continue !== false, taskResult.value, target ?? undefined, params.token_budget), draft.mode === "sisyphus" ? "sisyphus" : "goal", draft.auditorEnabled), draft.agentInitiated ? _signal : undefined);
				} catch (error) {
					if (_signal?.aborted && draft.agentInitiated) commitAgentTweakDecision({ decision: "cancel", unavailable: true, registered, proposal: draft, ports: decisionPorts });
					if (review) review.recordFailure(error);
					return { isError: true, content: [{ type: "text", text: `${proposalDialogFailureMessage(error)} Do not retry the dialog until the host issue is resolved.` }], details: goalDetails(core.state.goal) };
				} finally {
					core.exitGoalModal();
				}
			}
			if (_signal?.aborted && draft.agentInitiated) {
				if (draft.agentInitiated) commitAgentTweakDecision({ decision: "cancel", unavailable: true, registered, proposal: draft, ports: decisionPorts });
				review?.recordFailure(new Error("Proposal aborted"));
				return { isError: true, content: [{ type: "text", text: "Goal proposal was aborted; no goal was changed." }], details: goalDetails(core.state.goal) };
			}
			const extracted = prepared.extracted;
			// §14: the durable proposal summary is part of the transcript for
			// EVERY outcome (confirm / continue refining / cancel), so the user
			// can review the proposal after the dialog closes.
			const summary = review ? review.record(confirmation) : budgetSummary + "\n\n" + buildProposalSummary({
				objective: extracted.objective,
				taskList: taskResult.value,
				verificationContract: extracted.verificationContract,
				autoContinue: params.auto_continue !== false,
				auditorEnabled: confirmation.auditorEnabled,
			});
			if (confirmation.decision === "cancel") {
				handleDraftDecision({ decision: "cancel", unavailable: confirmation.unavailable, registered, proposal: draft, auditorEnabled: confirmation.auditorEnabled, ports: decisionPorts });
				return {
					content: [{ type: "text", text: `${summary}\n\nDraft cancelled; no goal was created. Run ${commandHint("goal", core.loadedCommands)} or ${commandHint("sisyphus", core.loadedCommands)} to start a new draft.` }],
					details: goalDetails(core.state.goal, undefined, { decision: "cancelled", ...(confirmation.feedback?.trim() ? { reason: confirmation.feedback.trim() } : {}) }),
				};
			}
			if (confirmation.unavailable) {
				// An agent-initiated proposal that cannot be shown was never
				// approved; it must not leave an active/persisted draft behind.
				const isAgent = handleDraftDecision({ decision: "continue", unavailable: true, registered, proposal: draft, auditorEnabled: confirmation.auditorEnabled, ports: decisionPorts });
				const stateNote = isAgent ? "; the proposed tweak was discarded and no draft was created"
					: " and drafting remains active";
				return { content: [{ type: "text", text: `${summary}\n\n${DIALOG_UNAVAILABLE_HINT} The goal was NOT changed${stateNote}; do not retry the dialog until the host supports it or the user explicitly restarts with PI_GOAL_AUTO_CONFIRM=1.` }], details: goalDetails(core.state.goal) };
			}
			if (confirmation.decision !== "confirm") {
				// Continue refining: preserve the user's auditor choice, target and
				// reason in memory AND in the durable session entry so a reload can
				// re-prove admission for the next proposal.
				const continueInvalid = checkAgentDecision(ctx, core, draft, registered, activeDraft(core), proposalToken, proposalRevision).conflict;
				if (continueInvalid) {
					return rejectDecision({ content: [{ type: "text", text: `${summary}\n\n${decisionRejectedText()}` }], details: goalDetails(core.state.goal) },
						review, "continue rejected: goal or draft changed while reviewing");
				}
				handleDraftDecision({ decision: "continue", unavailable: false, registered, proposal: draft, auditorEnabled: confirmation.auditorEnabled, ports: decisionPorts });
				// §proposal-adjust: the user can type the adjustment in the dialog
				// itself (the "Continue chatting" option opens an editor). The goal
				// is still untouched and drafting stays active — the same continue
				// semantics as before — but the typed text arrives verbatim so the
				// agent does not have to ask what should be revised.
				const feedback = confirmation.feedback?.trim();
				const refinement = feedback
					? `Goal draft refinement requested. The goal was not changed; the user typed this adjustment request in the dialog (verbatim):\n${feedback}\n\nUse this request as the refinement instruction.`
					: "Goal draft refinement requested. The goal was not changed; ask what the user wants revised before proposing again.";
				return {
					content: [{ type: "text", text: `${summary}\n\n${refinement}` }],
					details: goalDetails(core.state.goal, undefined, { decision: "refining", ...(feedback ? { reason: feedback } : {}) }),
				};
			}
			const skipAuditor = confirmation.auditorEnabled === false;
			if (draft.mode !== "tweak") {
				// F2: if the confirmation carried no task plan but the objective has
				// structure, bootstrap the derived tree so the goal starts trackable.
				const effectiveTaskList: GoalTaskList | undefined = taskResult.value ?? (() => {
					const derived = deriveTasksFromObjective(extracted.objective);
					return derived && derived.length > 0 ? { tasks: derived, blockCompletion: false, proposedAt: nowIso() } : undefined;
				})();
				core.replaceGoal({ objective: extracted.objective, autoContinue: params.auto_continue !== false, sisyphus: expectedSisyphus, taskList: effectiveTaskList, skipAuditor }, ctx, true, extracted.verificationContract, proposedBudget);
				clearGoalDrafting(core, ctx);
				const created = core.state.goal;
				return { content: [{ type: "text", text: `${summary}\n\n${buildGoalCreatedReport({
					objective: extracted.objective,
					confirmed: true,
					goalId: created?.id,
					filePath: created?.activePath,
					taskCount: created?.taskList ? countTasks(created.taskList.tasks) : undefined,
					verificationContract: created?.verificationContract,
					auditorEnabled: !skipAuditor,
					tokenBudget: created?.tokenBudget,
				})}` }], details: goalDetails(core.state.goal), terminate: true };
			}
			if (!target) return { content: [{ type: "text", text: commandInstructions("The goal changed while drafting; review it and start /goal-tweak again.", core.loadedCommands) }], details: goalDetails(core.state.goal) };
			const token = proposalToken!;
			const finalFlushError = core.goalService.flushForAudit(ctx, draft.agentInitiated === true);
			if (!draft.agentInitiated) core.reconcileFocusedGoalFromDisk(ctx);
			const checked = checkAgentDecision(ctx, core, draft, registered, activeDraft(core), token, proposalRevision);
			const authoritative = checked.fresh;
			if (checked.conflict) {
				if (checked.conflict === "goal") commitAgentTweakDecision({ decision: "cancel", unavailable: true, registered, proposal: draft, ports: decisionPorts });
				const reason = checked.conflict === "goal" ? "Goal tweak was not applied: the goal changed while reviewing this proposal; re-read it and propose again." : "The active draft changed while reviewing this proposal; the tweak was NOT applied and the new draft was left untouched.";
				return { content: [{ type: "text", text: `${summary}\n\n${reason}` }], details: goalDetails(core.state.goal) };
			}
			if (finalFlushError || core.goalService.isTurnBuffered() || !core.isFocusedOperationCurrent(token) || core.state.goal?.revision !== proposalRevision || core.state.goal?.status === "complete") {
				// A manual tweak keeps its draft on conflict (baseline behavior);
				// an agent proposal only clears a draft it still owns.
				if (draft.agentInitiated) commitAgentTweakDecision({ decision: "cancel", unavailable: true, registered, proposal: draft, ports: decisionPorts });
				return {content: [{type: "text", text: "Goal tweak was not applied: the goal changed during confirmation. Review and propose again."}], details: goalDetails(core.state.goal)};
			}
			const now = nowIso();
			// §7.5 merge: a goal tweak must never change the status of steps that
			// persist across the tweak. The proposed list merges into the goal's
			// existing tree by id (same semantics as set_goal_tasks): surviving ids
			// keep status/evidence/completedAt/skippedAt/skipReason, new ids start
			// pending, removed ids drop. currentTaskId survives only while its task
			// is still pending in the merged tree.
			// §tweak-resume: a confirmed tweak is a deliberate revision of a
			// stalled goal — set when the goal actually transitions out of
			// paused/blocked so the post-apply glue can resume accounting,
			// continuation, and the ledger event.
			let resumed = false;
			const workflowRejection = workflowTweakRejection(core, ctx, target.id, extracted.objective);
			if (workflowRejection) return { content: [{ type: "text", text: workflowRejection }], details: goalDetails(core.state.goal) };
			const result = core.goalService.apply(ctx, {
				reconcile: false, focusToken: token, refreshFromDisk: true,
				mutate: (goal) => {
					const projected = projectLockedTweak({ goal, fresh: draft.agentInitiated ? readAuthoritativeGoal(ctx, core) : null, authoritative, agentInitiated: draft.agentInitiated === true, targetId: target.id, revision: proposalRevision, review: review!, auditorEnabled: confirmation.auditorEnabled, now, signal: draft.agentInitiated ? _signal : undefined });
					resumed = projected.resumed;
					return projected.candidate;
				},
				ledger: (written) => [...((authoritative ?? target) && (authoritative ?? target)!.tokenBudget !== written.tokenBudget ? [{type: "goal_budget_changed" as const, goalId: written.id, oldBudget: (authoritative ?? target)!.tokenBudget ?? null, newBudget: written.tokenBudget ?? null, tokensUsed: written.usage.tokensUsed, at: written.updatedAt}] : []), ...((authoritative ?? target) && (authoritative ?? target)!.status !== "budget_limited" && written.status === "budget_limited" ? [{type: "goal_budget_limited" as const, goalId: written.id, budget: written.tokenBudget!, tokensUsed: written.usage.tokensUsed, at: written.updatedAt}] : []), { type: "goal_tweaked", goalId: written.id, changeSummary: "Goal revised through /goal-tweak drafting.", at: written.updatedAt }, ...(taskResult.value ? [{ type: "task_list_set" as const, goalId: written.id, taskCount: countTasks(written.taskList?.tasks), blockCompletion: draft.agentInitiated ? written.taskList?.blockCompletion === true : taskResult.value.blockCompletion, at: written.updatedAt }] : [])],
			});
			if (!result.ok) return { content: [{ type: "text", text: "Goal tweak was not applied: " + result.message }], details: goalDetails(core.state.goal) };
			if (resumed) {
				try {
					core.goalService.appendEvents(ctx, [{ type: "goal_resumed", goalId: result.goal.id, reason: "tweak", at: nowIso() }]);
				} catch {
					// Ledger append failure should not crash the tweak.
				}
			}
			core.clearContinuationState();
			// The objective changed: re-supply the authoritative goal-context
			// message so the policy message in history matches the live goal.
			core.sendGoalContextMessage(ctx, "tweaked");
			if (!budgetReached(result.goal)) core.runtime.consumePostBudgetReminder();
			else { core.runtime.armPostBudgetReminder(); core.clearActiveAccounting(); core.scheduler.cancelTimer(); }
			core.updateUI(ctx);
			let schedulingNote = "";
			if (resumed) {
				// Resume glue mirrors replaceGoal: restart accounting and queue
				// the auto-continuation so the revived goal keeps going.
				core.beginAccounting();
				const scheduling = core.scheduler.declare(ctx, {kind: "ready"});
				if (!scheduling.terminate) schedulingNote = "\n" + scheduling.content.filter(item => item.type === "text").map(item => item.text).join("\n");
				core.queueContinuation(ctx, true);
			}
			if (draft.agentInitiated) commitAgentTweakDecision({ decision: "confirm", unavailable: false, registered, proposal: draft, ports: decisionPorts });
			else clearGoalDrafting(core, ctx);
			return { content: [{ type: "text", text: `${summary}\n\nGoal tweak confirmed and applied.\n${formatGoalBudget(result.goal.tokenBudget)}${schedulingNote}${result.goal.status === "budget_limited" ? "\nConsumed tokens already meet this budget; the goal remains budget-limited." : result.goal.status === "paused" ? commandInstructions("\nGoal remains paused. Use /goal-resume to continue when scheduling permits.", core.loadedCommands) : ""}` }], details: goalDetails(result.goal), terminate: true };
			});
		},
		renderCall(args, theme, context) {
			// §proposal-presentation: the tool-call display lands in the terminal
			// buffer the moment the tool call starts — BEFORE the confirmation
			// dialog opens — so it is the scrollable "complete presentation" of
			// the goal. It must show the full objective contract AND every task
			// line; the dialog frame alone cannot (its churn-guard bound keeps
			// it within the terminal height). The user can scroll up and read
			// everything while the dialog is open ("the user can just scroll").
			const tweakCall = renderTweakCall(activeDraft(core)?.mode === "tweak" || args?.tweak != null, theme, context, { target: core.state.goal, args, agentInitiated: activeDraft(core)?.agentInitiated, auditorEnabled: activeDraft(core)?.auditorEnabled ?? !(core.state.goal?.skipAuditor ?? (loadGoalSettings(context?.cwd ?? process.cwd()).auditor?.disabled === true)) });
			if (tweakCall) return tweakCall;
			const objective = String(args?.objective ?? "");
			let text = theme.fg("toolTitle", "propose_goal_draft ") + theme.fg("muted", objective);
			const flatTasks = Array.isArray(args?.tasks) ? (args.tasks as FlatTaskInput[]) : [];
			// §single-task-set: a proposal shows exactly ONE task set — the set
			// that will actually be persisted. Explicit tasks are that set; a
			// tweak without explicit tasks retains the current list (mirror
			// proposalText — never a derived-from-objective phantom); a new
			// draft without explicit tasks shows the F2-derived preview derived
			// from the SAME objective text the apply path persists (extracted).
			let taskBlock: { header: string; lines: string[] } | null = null;
			if (flatTasks.length > 0) {
				taskBlock = { header: "Tasks proposed for confirmation:", lines: flatTasks.map((t) => `[ ] ${t.id}: ${t.title}`) };
			} else if (activeDraft(core)?.mode === "tweak") {
				const retained = core.state.goal?.taskList?.tasks;
				if (retained && retained.length > 0) {
					taskBlock = { header: "Current task list (retained unchanged):", lines: renderConfirmationTasks(retained, 0) };
				}
			} else {
				const derived = deriveTasksFromObjective(extractVerificationContract(objective).objective) ?? [];
				if (derived.length > 0) {
					taskBlock = { header: "Tasks derived from the objective (confirm or ask the agent to adjust):", lines: renderConfirmationTasks(derived, 0) };
				}
			}
			if (taskBlock) {
				text += "\n\n" + theme.fg("toolTitle", theme.bold(taskBlock.header)) + "\n" + theme.fg("toolOutput", taskBlock.lines.join("\n"));
			}
			if (args?.auto_continue === false) text += "\n\n" + theme.fg("muted", "Automatic continuation: disabled");
			if (args?.block_completion === true) text += "\n\n" + theme.fg("muted", "Block completion on pending tasks: enabled");
			return new Text(text, 0, 0);
		},
		renderResult(result, _opts, theme, context) { return renderTweakReview(result, _opts.expanded, theme, context) ?? renderGoalResult(result, _opts, theme); },
	}));
}

import { sharedLiveRetention } from "./goal-live-retention.ts";
import { sharedRequestTrace } from "./goal-request-trace.ts";
import { t } from "./i18n/index.ts";
import { installGoalWorkflowClear, routeNativeGoalClear, type GoalWorkflowClearHooks } from "./goal-workflow-clear.ts";
import { resumeWithWorkflowPreparation } from "./goal-workflow-resume.ts";
import { GOAL_COMMANDS, commandHint, commandPaths, commandProblems, commandRoutes, matchCommandRoute, type GoalCommandId } from "./goal-controls.ts";
import { installGoalWorkflowControl, type GoalWorkflowActionHooks } from "./goal-workflow-control.ts";
import { showGoalControls } from "./widgets/goal-controls-dialog.ts";
import { goalStoragePath, goalStorageRoot } from "./storage/goal-root.ts";
import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extractVerificationContract, sisyphusObjectiveSufficient } from "./goal-contract.ts";
import { oneLineSummary } from "./goal-render.ts";
import { unfocusGoalCommand } from "./fork-unfocus.ts";
import {
	goalSettingsPath,
	goalGlobalSettingsPath,
	goalLocalSettingsPath,
	loadGoalSettings,
	loadSettingsSnapshot,
	mutateSettingsLayer,
	envOverrideFor,
	type GoalSettings,
	type SettingsMutation,
	type SettingsScope,
} from "./goal-settings.ts";
import {
	buildGoalListText,
	buildUnfocusedOpenGoalsSummary,
	goalSelectorLabel,
	otherOpenGoalCount,
} from "./goal-pool.ts";
import { clearGoalCommandMessage } from "./goal-policy.ts";
import { invalidateGoalLedgerCache, readGoalLedger } from "./goal-ledger.ts";
import { buildGoalStatusText } from "./goal-status.ts";
import {
	AUDITOR_PROJECT_RESOURCES_MIGRATION_NOTICE,
	DEFAULT_AUDITOR_AGENT,
	DEFAULT_AUDITOR_TIMEOUT_MS,
	DEFAULT_CHANGE_MANIFEST_DEPTH,
	MAX_AUDITOR_TIMEOUT_MS,
	effectiveSettingsReport,
	invalidateGoalSettingsCache,
	loadGoalSettingsFileConfig,
} from "./goal-settings.ts";
import { invalidateGoalPoolCache, readActiveGoalPool } from "./storage/goal-files.ts";
import { nowIso, type GoalMode, type GoalRecord } from "./goal-record.ts";
import { clearGoalDrafting, hasActiveDraft, startGoalDrafting } from "./goal-drafting.ts";
import { deleteChangeBaseline, readChangeBaseline } from "./goal-change-baseline.ts";
import { computeChangeDelta } from "./goal-change-delta.ts";
import {
	executeRollback,
	formatRollbackReport,
	planRollback,
	writeRollbackBackup,
} from "./goal-change-rollback.ts";
import { formatRecoveryReport, runRecoveryReport, runRecoveryRepair } from "./goal-recovery.ts";
import { formatCheckpointHealthReport, readSessionCheckpointHealth } from "./goal-session-health.ts";

/**
 * JSON-ish shape reachable along a canonical settings path: a leaf value, an
 * intermediate layer object, or undefined when a segment is missing.
 */
type SettingsPathValue = string | number | boolean | null | SettingsPathValue[] | { [key: string]: SettingsPathValue };

function poolRevisions(pool: ReadonlyMap<string, GoalRecord>): Map<string, number> {
	return new Map([...pool].map(([id, goal]) => [id, goal.revision ?? 0]));
}

export interface GoalRefreshState {
	poolIds: Iterable<string>;
	revisions?: ReadonlyMap<string, number>;
	ledgerEvents: number;
	ledgerMalformed: number;
	/** Stable fingerprint of the effective settings (JSON of the parsed file). */
	settings: string;
}

/**
 * Pure diff of a goal-refresh cycle (before invalidation vs after re-read).
 * Unit-testable without the command harness; the command renders the changes.
 */
export function diffGoalRefreshState(before: GoalRefreshState, after: GoalRefreshState): string[] {
	const changes: string[] = [];
	const beforeIds = new Set(before.poolIds);
	const afterIds = new Set(after.poolIds);
	const added = [...afterIds].filter((id) => !beforeIds.has(id)).sort();
	const removed = [...beforeIds].filter((id) => !afterIds.has(id)).sort();
	if (added.length > 0) changes.push(t("pool: {count} goal(s) added — {ids}", { count: added.length, ids: added.join(", ") }));
	if (removed.length > 0) changes.push(t("pool: {count} goal(s) removed — {ids}", { count: removed.length, ids: removed.join(", ") }));
	for (const [id, revision] of after.revisions ?? []) {
		const old = before.revisions?.get(id);
		if (old !== undefined && old !== revision) changes.push(t("pool: {id} changed on disk (revision {before} -> {after})", { id, before: old, after: revision }));
	}
	if (after.ledgerEvents !== before.ledgerEvents) {
		changes.push(t("ledger: {before} -> {after} events", { before: before.ledgerEvents, after: after.ledgerEvents }));
	}
	if (after.ledgerMalformed !== before.ledgerMalformed) {
		changes.push(t("ledger: malformed entries {before} -> {after}", { before: before.ledgerMalformed, after: after.ledgerMalformed }));
	}
	if (before.settings !== after.settings) {
		changes.push(t("settings: effective settings changed (external edit)"));
	}
	return changes;
}
import {
	AUDITOR_THINKING_LEVELS,
	buildAuditorModelChoices,
	configuredAuditorModelKey,
	filterAuditorModelChoices,
	parseManualAuditorModel,
	thinkingLevelChoices,
	type AuditorChoice,
} from "./auditor-selector.ts";
import type { GoalCore } from "./goal-state.ts";

/**
 * Stable command actions retain their lifecycle checks. Configured invocation
 * paths are registered at load time; aliases and subcommands share the same
 * handler and argument completion. /goal-settings remains the recovery entry.
 */
import { extractVerifyCommand, isVerifyCommandTrusted, trustVerifyCommand } from "./goal-verify-command.ts";
export function registerGoalCommands(core: GoalCore, registerRoots = true) {
	const { pi } = core;
	if (registerRoots) installGoalWorkflowControl(core, { pause: handleGoalPause, resume: resumeWorkflowGoal, unfocus: (ctx, check) => unfocusGoalCommand(core, ctx, check) });
	if (registerRoots) installGoalWorkflowClear(core, handleGoalClear);
	type Definition = { description: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> };
	const actions = new Map<GoalCommandId, Definition>();
	const define = (id: GoalCommandId, definition: Definition): void => { actions.set(id, definition); };

	async function chooseOpenGoal(ctx: ExtensionContext, title: string, onSelected?: (goalId: string) => void): Promise<GoalRecord | null> {
		const selectedGoal = () => {
			const goal = core.state.goal;
			if (goal) onSelected?.(goal.id);
			return goal;
		};
		core.reconcileFocusedGoalFromDisk(ctx);
		if (core.state.goal && core.state.goal.status !== "complete") return selectedGoal();
		const open = core.state.openGoals();
		if (open.length === 0) return null;
		if (open.length === 1) {
			const only = open[0];
			if (!only) return null;
			core.focus.setFocus(only.id, ctx, "selected");
			return selectedGoal();
		}
		if (!ctx.hasUI) {
			ctx.ui.notify(buildUnfocusedOpenGoalsSummary(open.length), "warning");
			return null;
		}
		const labels = open.map((item) => goalSelectorLabel(item, core.state.focusedGoalId));
		const byLabel = new Map(labels.map((label, index) => [label, open[index]?.id]));
		core.state.enterModal();
		try {
			const selected = await ctx.ui.select(title, labels);
			const selectedId = selected ? byLabel.get(selected) : undefined;
			if (!selectedId) {
				ctx.ui.notify("Goal focus unchanged.", "info");
				return null;
			}
			core.focus.setFocus(selectedId, ctx, "selected");
			return selectedGoal();
		} finally {
			core.state.exitModal();
		}
	}

	async function focusGoalCommand(ctx: ExtensionContext): Promise<void> {
		const open = core.state.openGoals();
		if (open.length === 0) {
			ctx.ui.notify(`No open goals. Use ${commandHint("goal", core.loadedCommands)} to draft one, or ${commandHint("goal-direct", core.loadedCommands)} <objective> to start immediately.`, "warning");
			return;
		}
		if (open.length === 1) {
			const only = open[0];
			if (!only) return;
			core.focus.setFocus(only.id, ctx, "selected");
			core.armFocusedContinuation(ctx);
			ctx.ui.notify(`Focused goal: ${oneLineSummary(only)}`, "info");
			return;
		}
		if (!ctx.hasUI) {
			ctx.ui.notify(buildGoalListText(core.state.goalsById, core.state.focusedGoalId), "info");
			return;
		}
		const labels = open.map((item) => goalSelectorLabel(item, core.state.focusedGoalId));
		const byLabel = new Map(labels.map((label, index) => [label, open[index]?.id]));
		core.state.enterModal();
		try {
			const selected = await ctx.ui.select("Focus open goal", labels);
			const selectedId = selected ? byLabel.get(selected) : undefined;
			if (!selectedId) {
				ctx.ui.notify("Goal focus unchanged.", "info");
				return;
			}
			core.focus.setFocus(selectedId, ctx, "selected");
			core.armFocusedContinuation(ctx);
		} finally {
			core.state.exitModal();
		}
		ctx.ui.notify(`Focused goal: ${oneLineSummary(core.state.goal)}`, "info");
	}


	async function handleDirectGoalSet(rawObjective: string, ctx: ExtensionContext, mode: GoalMode): Promise<void> {
		const raw = rawObjective.trim();
		if (!raw) {
			const command = `${commandHint(mode === "sisyphus" ? "sisyphus-direct" : "goal-direct", core.loadedCommands)} <objective>`;
			ctx.ui.notify(`No objective provided. Use ${command}.`, "warning");
			return;
		}
		if (mode === "sisyphus" && !sisyphusObjectiveSufficient(raw)) {
			ctx.ui.notify(`A Sisyphus objective needs ordered steps with per-step done criteria. Use ${commandHint("sisyphus", core.loadedCommands)} for guided drafting, or provide numbered steps (1) ..., 2) ...) in the objective.`, "warning");
			return;
		}
		const settings = loadGoalSettings(ctx.cwd);
		const { objective, verificationContract } = settings.disableContracts ? { objective: raw, verificationContract: undefined } : extractVerificationContract(raw);
		const command = extractVerifyCommand(verificationContract);
		// Slash handlers are also reachable via RPC. Invocation alone cannot attest authorship.
		if (command && !isVerifyCommandTrusted(ctx.cwd, command) && ctx.hasUI && await ctx.ui.confirm("Trust verification command?", `${ctx.cwd}\n${command}`)) trustVerifyCommand(ctx.cwd, verificationContract);
		clearGoalDrafting(core, ctx);
		core.clearContinuationState();
		core.clearActiveAccounting();
		core.lifecycle.create({ objective, autoContinue: true, sisyphus: mode === "sisyphus" }, ctx, true, verificationContract);
	}

	async function runGoalRecovery(rawArgs: string, ctx: ExtensionContext): Promise<void> {
		const report = runRecoveryReport(ctx);
		if (/^repair$/i.test(rawArgs)) {
			const result = await runRecoveryRepair(ctx, report, async () => {
				const confirmed = await ctx.ui.confirm(`Remove ${report.staleLocks.length} stale lock(s) and refresh the pool snapshot?`, `Files are backed up to .pi/goals/.recovery-backup first.`);
				return confirmed === true;
			});
			if (result.confirmed) {
				ctx.ui.notify(result.applied.length > 0
					? `goal-recovery repair: ${result.applied.length} operation(s) applied.\n${result.applied.map((a) => `  - ${a}`).join("\n")}\nBackup: ${result.backupDir}`
					: "goal-recovery repair: nothing to repair.", "info");
			} else {
				ctx.ui.notify("goal-recovery repair: cancelled — nothing changed.", "info");
			}
			return;
		}
		// Issue #30: surface persisted-checkpoint health for this session file
		// (read-only). Legacy full checkpoints are repairable offline with the
		// shipped pi-goal-x-recover CLI; this command never writes.
		const sessionFile = (ctx.sessionManager as { getSessionFile?: () => string | undefined } | undefined)?.getSessionFile?.();
		const checkpointHealth = sessionFile ? readSessionCheckpointHealth(sessionFile) : null;
		const checkpointSection = checkpointHealth && checkpointHealth.total > 0
			? `\n\n${formatCheckpointHealthReport(checkpointHealth, sessionFile)}`
			: "";
		ctx.ui.notify(
			formatRecoveryReport(report, core.loadedCommands) + checkpointSection,
			report.healthy && (checkpointHealth?.legacyFull ?? 0) === 0 ? "info" : "warning",
		);
	}

	async function runGoalRefresh(ctx: ExtensionContext): Promise<void> {
		// Pre-state snapshots are cache-served (0 fs ops); the re-reads after
		// invalidation go cold. This is the explicit user-owned path for picking
		// up external edits — no watchers, no per-turn polling.
		const beforePool = readActiveGoalPool(ctx);
		const beforeLedger = readGoalLedger(ctx);
		// Settings: the before fingerprint is cache-served; the after one is a
		// cold re-read after invalidation — so an external settings edit shows
		// up as a fingerprint difference.
		const beforeSettings = settingsFingerprint(ctx);

		invalidateGoalPoolCache();
		invalidateGoalLedgerCache();
		invalidateGoalSettingsCache();

		const afterPool = readActiveGoalPool(ctx);
		const afterLedger = readGoalLedger(ctx);
		const afterSettings = settingsFingerprint(ctx);

		const changes = diffGoalRefreshState({
			poolIds: beforePool.keys(),
			revisions: poolRevisions(beforePool),
			ledgerEvents: beforeLedger.events.length,
			ledgerMalformed: beforeLedger.malformed,
			settings: beforeSettings,
		}, {
			poolIds: afterPool.keys(),
			revisions: poolRevisions(afterPool),
			ledgerEvents: afterLedger.events.length,
			ledgerMalformed: afterLedger.malformed,
			settings: afterSettings,
		});

		const text = changes.length > 0
			? `goal-refresh: re-read caches from disk — ${changes.length} change(s):\n${changes.map((c) => `  - ${c}`).join("\n")}`
			: "goal-refresh: no changes detected — caches were already current.";
		ctx.ui.notify(text, "info");
		core.scheduler.refreshSettings(ctx);
		core.updateUI(ctx);
	}

	/** Stable fingerprint of the effective settings (cache-served before invalidation). */
	function settingsFingerprint(ctx: ExtensionContext): string {
		return JSON.stringify(loadGoalSettingsFileConfig(ctx.cwd));
	}

	async function showGoalStatus(rawArgs: string, ctx: ExtensionContext): Promise<void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (core.state.goal) core.lifecycle.syncPromptFromDisk(ctx);
		const view = core.view.goalForDisplay() ?? core.state.goal;
		const otherCount = otherOpenGoalCount(core.state.goalsById, core.state.focusedGoalId);
		const verbose = /^\s*verbose\b/i.test(rawArgs);
		const health = /^\s*health\b/i.test(rawArgs);
		const ledger = readGoalLedger(ctx);
		const text = buildGoalStatusText({
            cacheLine: verbose ? [core.state.cacheStats.line(), sharedLiveRetention().restartNote(), sharedRequestTrace().note()].filter(Boolean).join("\n") || undefined : undefined,
			commands: core.loadedCommands,
			keybindings: loadGoalSettings(ctx.cwd).keybindings,
			maxAutonomousRuns: loadGoalSettings(ctx.cwd).maxAutonomousRuns,
			idleContinuationBackoff: loadGoalSettings(ctx.cwd).idleContinuationBackoff,
			goal: view,
			focused: view !== null && core.state.focusedGoalId === view.id,
			otherOpenGoals: otherCount,
			ledgerEvents: ledger.events,
			ledgerMalformed: ledger.malformed,
			verbose,
			health,
			activeFilePresent: health && view?.activePath
				? existsSync(goalStoragePath(ctx, view.activePath))
				: undefined,
			// Issue #30: checkpoint growth report (health view only, read-only).
			checkpointHealth: health
				? readSessionCheckpointHealth(
					(ctx.sessionManager as { getSessionFile?: () => string | undefined } | undefined)?.getSessionFile?.() ?? "",
				)
				: null,
			checkpointSessionFile: (ctx.sessionManager as { getSessionFile?: () => string | undefined } | undefined)?.getSessionFile?.(),
			// §13.2: effective settings with provenance appear only in verbose mode;
			// the standard mode stays free of settings noise (§13.1).
			settingsReport: verbose ? [...effectiveSettingsReport(ctx.cwd), `effective goal pool: ${goalStorageRoot(ctx)}`] : [],
		});
		ctx.ui.notify(text, "info");
		core.updateUI(ctx);
	}

	async function handleGoalPause(ctx: ExtensionContext, workflow?: GoalWorkflowActionHooks): Promise<void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (workflow && !workflow.isCurrent()) return;
		if (!core.state.goal) {
			if (otherOpenGoalCount(core.state.goalsById, null) > 0) {
				const selected = await chooseOpenGoal(ctx, "Pause which open goal?");
				if (!selected) return;
			} else {
				ctx.ui.notify("No goal is set.", "warning");
				return;
			}
		}
		const currentGoal = core.state.goal;
		if (!currentGoal) return;
		if (currentGoal.status === "complete") {
			ctx.ui.notify("Goal is complete.", "warning");
			return;
		}
		if (currentGoal.status === "paused") {
			workflow?.applied();
			ctx.ui.notify(`Goal is already paused. Use ${commandHint("goal-resume", core.loadedCommands)} to continue.`, "info");
			if (!ctx.isIdle()) ctx.abort?.();
			return;
		}
		core.interruption.reset();
		ctx.ui.setStatus("goal-interrupt", undefined);
		core.pauseActiveGoal(ctx);
		workflow?.applied();
		ctx.abort?.();
	}

	async function resumeFocusedGoal(ctx: ExtensionContext, start: "kickoff" | "user-message" = "kickoff", workflow?: GoalWorkflowActionHooks): Promise<boolean> {
		const goal = core.state.goal;
		if (!goal) { ctx.ui.notify("No goal is focused.", "warning"); return false; }
		const owner = core.sessionOwner;
		const focus = core.state.focusToken(goal.id);
		const stillOwned = () => core.sessionOwner === owner && core.state.isTokenCurrent(focus)
			&& workflow?.isCurrent() !== false;
		if (!(await resumeWithWorkflowPreparation(core, ctx, stillOwned, undefined, start))) return false;
		workflow?.applied();
		ctx.ui.notify("Goal resumed; autonomous allowance renewed.", "info");
		// Append ledger event for resumption
		try {
			core.goalService.appendEvents(ctx, [{
				type: "goal_resumed",
				goalId: goal.id,
				reason: "user",
				at: nowIso(),
			}]);
		} catch {
			// Ledger append failure should not crash resume
		}
		return true;
	}

	async function resumeWorkflowGoal(ctx: ExtensionContext, workflow?: GoalWorkflowActionHooks): Promise<void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (workflow?.isCurrent() === false) return;
		await resumeFocusedGoal(ctx, "kickoff", workflow);
	}

	async function handleGoalResume(rawArgs: string, ctx: ExtensionContext): Promise<void> {
		const message = rawArgs.trim();
		if (message) core.pi.sendUserMessage(message, { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
		core.reconcileFocusedGoalFromDisk(ctx);
		if (!core.state.goal && otherOpenGoalCount(core.state.goalsById, null) > 0) {
			const owner = core.sessionOwner;
			let revision: number | undefined;
			const selected = await chooseOpenGoal(ctx, "Resume or focus open goal", () => { revision = core.state.focusRevision; });
			if (!selected || core.sessionOwner !== owner || core.state.focusRevision !== revision) return;
		}
		await resumeFocusedGoal(ctx, message ? "user-message" : "kickoff");
	}

	/**
	 * One declarative row table for the settings menu (follow-up Stage 1).
	 * Rendering and dispatch both derive from SETTING_ROWS so the displayed
	 * fields are present and operable.
	 */
	type SettingRow = {
		key: keyof GoalSettings | string;
		label: string;
		section: "Goal behavior" | "Task tracking" | "Completion auditor" | "Blocker Oracle" | "Advanced execution";
		kind: "boolean" | "modelSelector" | "thinking" | "positiveInteger" | "agentName" | "enum";
		/** Allowed values for `kind: "enum"` rows. */
		choices?: readonly string[];
		/** Settings path for the mutation (defaults to [key]). */
		path?: string[];
		help?: string;
	};

	const SETTING_ROWS: readonly SettingRow[] = [
		{ key: "autoSelectSingleGoal", label: "autoSelectSingleGoal", section: "Goal behavior", kind: "boolean" },
		{ key: "hideUnfocusedBanner", label: "hideUnfocusedBanner", section: "Goal behavior", kind: "boolean" },
		{ key: "disableContracts", label: "disableContracts", section: "Goal behavior", kind: "boolean" },
		{ key: "strictExecutionContract", label: "explicit execution contracts (opt-in)", section: "Goal behavior", kind: "boolean" },
		{ key: "maxAutonomousRuns", label: "autonomous run allowance", section: "Goal behavior", kind: "positiveInteger" },
		{ key: "showAutonomousRuns", label: "show autonomous runs line", section: "Goal behavior", kind: "boolean" },
		{ key: "showContextUsage", label: "show context usage line", section: "Goal behavior", kind: "boolean" },
		{ key: "stallTimeoutMinutes", label: "stall timeout (minutes)", section: "Goal behavior", kind: "positiveInteger" },
		{ key: "objectiveMaxChars", label: "max objective length (0 = none)", section: "Goal behavior", kind: "positiveInteger" },
		{ key: "idleContinuationBackoff", label: "slow repeated idle replies (opt-in)", section: "Advanced execution", kind: "boolean",
			help: "Slows repeated replies without recognized work. May delay reasoning or custom tools. For a hard stop, set an autonomous run allowance." },
		{ key: "disableTasks", label: "disableTasks", section: "Task tracking", kind: "boolean" },
		{ key: "subtaskDepth", label: "subtaskDepth", section: "Task tracking", kind: "positiveInteger" },
		{ key: "auditorDisabled", label: "auditor disabled", section: "Completion auditor", kind: "boolean", path: ["auditor", "disabled"] },
		{ key: "auditorAgent", label: "auditor agent", section: "Completion auditor", kind: "agentName", path: ["auditor", "agent"] },
		{ key: "auditorTimeoutMs", label: "auditor timeout (ms)", section: "Completion auditor", kind: "positiveInteger", path: ["auditor", "timeoutMs"] },
		{ key: "auditorProvider", label: "provider", section: "Completion auditor", kind: "modelSelector", path: ["auditor"] },
		{ key: "auditorModel", label: "model", section: "Completion auditor", kind: "modelSelector", path: ["auditor"] },
		{ key: "auditorThinkingLevel", label: "thinking_level", section: "Completion auditor", kind: "thinking", path: ["auditor", "thinkingLevel"] },
		{ key: "auditorChangeManifest", label: "change manifest", section: "Completion auditor", kind: "enum", choices: ["auto", "off"], path: ["auditor", "changeManifest"] },
		{ key: "auditorChangeManifestDepth", label: "change manifest scan depth", section: "Completion auditor", kind: "positiveInteger", path: ["auditor", "changeManifestDepth"] },
		{ key: "auditorWarmContext", label: "auditor warm context", section: "Completion auditor", kind: "boolean", path: ["auditor", "warmContext"] },
		{ key: "auditorStrictness", label: "auditor strictness", section: "Completion auditor", kind: "enum", choices: ["balanced", "strict", "lenient"], path: ["auditor", "strictness"] },
		// Issue #26: opt-in blocker Oracle. Disabled by default; provider/model
		// must BOTH be set explicitly — the executor model is never used silently.
		{ key: "oracleEnabled", label: "oracle enabled", section: "Blocker Oracle", kind: "boolean", path: ["oracle", "enabled"] },
		{ key: "oracleProvider", label: "oracle provider", section: "Blocker Oracle", kind: "modelSelector", path: ["oracle"] },
		{ key: "oracleModel", label: "oracle model", section: "Blocker Oracle", kind: "modelSelector", path: ["oracle"] },
		{ key: "oracleThinkingLevel", label: "oracle thinking_level", section: "Blocker Oracle", kind: "thinking", path: ["oracle", "thinkingLevel"] },
		{ key: "oracleProjectResources", label: "oracle project resources", section: "Blocker Oracle", kind: "boolean", path: ["oracle", "projectResources"] },
		{ key: "oracleMaxFailedAttemptsPerBlocker", label: "max failed attempts per blocker", section: "Blocker Oracle", kind: "positiveInteger", path: ["oracle", "maxFailedAttemptsPerBlocker"] },
	];

	function settingsValue(config: GoalSettings, key: keyof GoalSettings | string): string {
		if (key === "idleContinuationBackoff" || key === "strictExecutionContract" || key === "disableTasks" || key === "disableContracts" || key === "autoSelectSingleGoal" || key === "auditorProjectResources" || key === "hideUnfocusedBanner" || key === "showAutonomousRuns" || key === "showContextUsage") {
			return config[key] === true ? "true" : "false";
		}
		if (key === "disabled") return config.auditor?.disabled === true ? "true" : "false";
		if (key === "auditorDisabled") return config.auditor?.disabled === true ? "true" : "false";
		if (key === "auditorAgent") return config.auditor?.agent ?? DEFAULT_AUDITOR_AGENT;
		if (key === "auditorTimeoutMs") return config.auditor?.timeoutMs !== undefined ? String(config.auditor.timeoutMs) : String(DEFAULT_AUDITOR_TIMEOUT_MS);
		if (key === "auditorChangeManifest") return config.auditor?.changeManifest ?? "auto";
		if (key === "auditorChangeManifestDepth") return config.auditor?.changeManifestDepth !== undefined ? String(config.auditor.changeManifestDepth) : String(DEFAULT_CHANGE_MANIFEST_DEPTH);
		if (key === "auditorWarmContext") return config.auditor?.warmContext === false ? "false" : "true";
		if (key === "auditorStrictness") return config.auditor?.strictness ?? "balanced";
		if (key === "subtaskDepth") return config.subtaskDepth !== undefined ? String(config.subtaskDepth) : "1";
		if (key === "maxAutonomousRuns") return config.maxAutonomousRuns === 0 ? "0 (disabled)" : String(config.maxAutonomousRuns ?? "unlimited (default)");
		if (key === "stallTimeoutMinutes") return config.stallTimeoutMinutes !== undefined ? String(config.stallTimeoutMinutes) : "0";
		if (key === "objectiveMaxChars") return config.objectiveMaxChars !== undefined ? String(config.objectiveMaxChars) : "0";
		if (key === "keybindings") return config.keybindings ? `${config.keybindings.dashboard.toggleExpand}, ${config.keybindings.dashboard.scrollUp}, ${config.keybindings.dashboard.scrollDown}` : "(default)";
		const value = (config as Record<string, unknown>)[key];
		return typeof value === "string" ? value : "(default)";
	}

	async function handleSettingsMenu(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			// Headless: read-only report of both layer paths.
			ctx.ui.notify(
				`Settings — project file: ${goalSettingsPath(ctx.cwd)}\nGlobal file: ${goalGlobalSettingsPath()}\nLocal file: ${goalLocalSettingsPath(ctx.cwd)}`,
				"info",
			);
			return;
		}

		/**
		 * After any mutation: sync the core's tasksEnabled view (the tool
		 * surface itself is constant — the task tools enforce disableTasks in
		 * their execute() guards) and refresh the UI. This is the central
		 * settings side-effect hook — no ad hoc per-row refresh code.
		 */
		const applyEffectiveSettings = (): void => {
			core.state.tasksEnabled = !loadGoalSettings(ctx.cwd).disableTasks;
			// PR #29: settings changes must be visible immediately — the banner
			// hide/restore happens through this coalesced UI refresh.
			core.updateUI(ctx);
		};

		const applyMutation = (scope: SettingsScope, mutation: SettingsMutation): boolean => {
			try {
				mutateSettingsLayer({ scope, cwd: ctx.cwd, mutation });
				applyEffectiveSettings();
				if (mutation.path[0] === "idleContinuationBackoff") core.scheduler.refreshSettings(ctx);
				return true;
			} catch (err) {
				ctx.ui.notify(`Settings change failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
				return false;
			}
		};

		const scopePath = (scope: SettingsScope): string =>
			scope === "global" ? goalGlobalSettingsPath() : scope === "local" ? goalLocalSettingsPath(ctx.cwd) : goalSettingsPath(ctx.cwd);

		core.state.enterModal();
		try {
			let scope: SettingsScope = "project";
			while (true) {
				const snapshot = loadSettingsSnapshot(ctx.cwd);
				const localLayer = snapshot[scope].layer as Record<string, unknown>;
				const options: string[] = [];
				options.push(`─── Editing: ${scope} (${scopePath(scope)}) ───`);
				options.push(`Scope: ${scope} (select to switch)`);
				options.push("Controls: commands, keys and pause order…");
				let lastSection: string | null = null;
				const pathOf = (row: SettingRow): string[] => row.kind === "modelSelector" && row.path
					? [...row.path, row.key === "auditorProvider" || row.key === "oracleProvider" ? "provider" : "model"]
					: row.path ?? [String(row.key)];
				/** Traverse a settings layer/snapshot; returns the raw node or leaf at `path`. */
				const valueAtPath = (obj: unknown, path: readonly string[]): SettingsPathValue | undefined => {
					let cursor: unknown = obj;
					for (const segment of path) {
						if (!cursor || typeof cursor !== "object") return undefined;
						cursor = (cursor as Record<string, unknown>)[segment];
					}
					return cursor === undefined ? undefined : (cursor as SettingsPathValue);
				};
				for (const row of SETTING_ROWS) {
					if (row.section !== lastSection) {
						options.push(`─── ${row.section} ───`);
						lastSection = row.section;
					}
					const rowPath = pathOf(row);
					const ownValue = valueAtPath(localLayer, rowPath);
					const envVar = typeof row.key === "string" ? envOverrideFor(row.key as keyof GoalSettings) : null;
					if (envVar) {
						options.push(`  ${row.label}: ${settingsValue(snapshot.value, row.key)} (source: environment ${envVar}; ${scope}: ${ownValue === undefined ? "unset" : String(ownValue)}; overridden by environment; read-only)`);
						continue;
					}
					const provenance = snapshot.provenance.get(rowPath.join("."));
					const displayValue = row.path
						? String(valueAtPath(snapshot.value, rowPath) ?? "(default)")
						: settingsValue(snapshot.value, row.key);
					const source = provenance?.source ?? "default";
					const masked = source === "local" && scope !== "local" || source === "project" && scope === "global";
					options.push(`  ${row.label}: ${displayValue} (source: ${source}; ${scope}: ${ownValue === undefined ? "unset" : String(ownValue)}${masked ? `; overridden by ${source}` : ""})`);
				}
				if (snapshot.value.auditorProjectResources === true) {
					options.push(`  Note: ${AUDITOR_PROJECT_RESOURCES_MIGRATION_NOTICE}`);
				}
				options.push("Done");
				const selected = await ctx.ui.select("Goal settings", options);
				if (!selected || selected === "Done") break;
				if (selected.startsWith("Controls:")) { if (await showGoalControls(core, ctx, scope)) return; continue; }
				if (selected.startsWith("───")) continue; // headers are not rows
				const trimmed = selected.trim();
				if (trimmed.startsWith("Scope:")) {
					scope = scope === "project" ? "local" : scope === "local" ? "global" : "project";
					continue;
				}
				const colon = trimmed.indexOf(":");
				if (colon === -1) continue;
				const label = trimmed.slice(0, colon).trim();
				const row = SETTING_ROWS.find((r) => r.label === label);
				if (!row) continue;
				const envVarForRow2 = envOverrideFor(row.key as keyof GoalSettings);
				if (envVarForRow2) {
					ctx.ui.notify(`${row.label} is read-only: overridden by the ${envVarForRow2} env var.`, "warning");
					continue;
				}
				// Per-row settings path (flat keys default to [key]; nested Blocker
				// Oracle rows carry explicit paths).
				const rowPath = row.path ?? [String(row.key)];
				const pathKeyStr = rowPath.join(".");
				const localValueAtPath = (() => {
					let cursor: unknown = localLayer;
					for (const segment of rowPath) {
						if (!cursor || typeof cursor !== "object") return undefined;
						cursor = (cursor as Record<string, unknown>)[segment];
					}
					return cursor;
				})();

				const inheritLabel = scope === "global" ? "Use default (delete global override)" : "Use inherited value";
				const hasLocalOverride = localValueAtPath !== undefined;

				if (row.kind === "boolean") {
					const actions = [
						`Set ${scope} override to true`,
						`Set ${scope} override to false`,
					];
					if (hasLocalOverride) actions.push(inheritLabel);
					actions.push("Cancel");
					const action = await ctx.ui.select(`${row.label} (${scope})${row.help ? `\n${row.help}` : ""}`, actions);
					if (!action || action === "Cancel") continue;
					if (action === inheritLabel) {
						applyMutation(scope, { op: "unset", path: rowPath });
						continue;
					}
					const value = action.endsWith("true");
					if (value !== localValueAtPath || !hasLocalOverride) {
						applyMutation(scope, { op: "set", path: rowPath, value });
					}
					continue;
				}

				if (row.kind === "enum") {
					const choices = row.choices ?? [];
					const current = settingsValue(snapshot.value, row.key);
					const actions = choices.map((choice) => (choice === current ? `✓ ${choice}` : choice));
					if (hasLocalOverride) actions.push("(default)");
					actions.push("Cancel");
					const picked = await ctx.ui.select(`Set ${row.label} (${scope})`, actions);
					if (!picked) continue;
					const choice = picked.trim().replace(/^\u2713\s+/, "");
					if (choice === "(default)") {
						if (hasLocalOverride) applyMutation(scope, { op: "unset", path: rowPath });
						continue;
					}
					if (!choices.includes(choice)) {
						ctx.ui.notify(`${row.label} must be one of: ${choices.join(", ")}`, "warning");
						continue;
					}
					applyMutation(scope, { op: "set", path: rowPath, value: choice });
					continue;
				}

				if (row.kind === "positiveInteger") {
					const allowsZero = row.key === "auditorChangeManifestDepth" || (!row.path && (row.key === "stallTimeoutMinutes" || row.key === "objectiveMaxChars" || row.key === "changeManifestDepth" || row.key === "maxAutonomousRuns"));
					const min = allowsZero ? 0 : 1;
					const actions = [`Set ${scope} override...`];
					if (hasLocalOverride) actions.push(inheritLabel);
					actions.push("Cancel");
					const action = await ctx.ui.select(`${row.label} (${scope})${row.help ? `\n${row.help}` : ""}`, actions);
					if (!action || action === "Cancel") continue;
					if (action === inheritLabel) {
						applyMutation(scope, { op: "unset", path: rowPath });
						continue;
					}
					const input = await ctx.ui.input(`Set ${row.label}`, String(snapshot.provenance.get(pathKeyStr)?.value ?? min));
					if (input === undefined) continue;
					// Full-string decimal validation: rejects 1.5, 1x, negatives,
					// infinity, and unsafe integers alike.
					const value = input.trim();
					if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min) {
						ctx.ui.notify(`${row.label} must be an integer >= ${min} (e.g. ${min}, ${min + 1}, ${min + 2})`, "warning");
						continue;
					}
					// Oracle attempt cap is bounded at 3 by the settings parser.
					if (row.path?.[0] === "oracle" && Number(value) > 3) {
						ctx.ui.notify(`${row.label} must be an integer between 1 and 3`, "warning");
						continue;
					}
					// auditorTimeoutMs is bounded at the Node.js timer ceiling by the
					// settings parser; reject here so the dialog feedback is immediate.
					if (row.key === "auditorTimeoutMs" && Number(value) > MAX_AUDITOR_TIMEOUT_MS) {
						ctx.ui.notify(`${row.label} must be an integer between 1 and ${MAX_AUDITOR_TIMEOUT_MS}`, "warning");
						continue;
					}
					applyMutation(scope, { op: "set", path: rowPath, value: Number(value) });
					continue;
				}

				if (row.kind === "thinking") {
					const currentValue = settingsValue(snapshot.value, row.key);
					const levels = thinkingLevelChoices(currentValue === "(default)" ? undefined : currentValue);
					const picked = await ctx.ui.select(`Set ${row.label} (${scope})`, levels);
					if (!picked) continue;
					const choice = picked.trim().replace(/^\u2713\s+/, "");
					if (choice === "(default)") {
						if (hasLocalOverride) applyMutation(scope, { op: "unset", path: rowPath });
						continue;
					}
					if (!(AUDITOR_THINKING_LEVELS as readonly string[]).includes(choice)) {
						ctx.ui.notify(`thinking_level must be one of: ${AUDITOR_THINKING_LEVELS.join(", ")} (or "(default)")`, "warning");
						continue;
					}
					applyMutation(scope, { op: "set", path: rowPath, value: choice });
					continue;
				}

				if (row.kind === "agentName") {
					const input = await ctx.ui.input(`Set ${row.label} (${scope})`, String(valueAtPath(snapshot.value, rowPath) ?? DEFAULT_AUDITOR_AGENT));
					if (input === undefined) continue;
					const agentName = input.trim();
					if (!agentName || agentName === DEFAULT_AUDITOR_AGENT) {
						if (hasLocalOverride) applyMutation(scope, { op: "unset", path: rowPath });
						continue;
					}
					applyMutation(scope, { op: "set", path: rowPath, value: agentName });
					continue;
				}

				// modelSelector rows (provider, model): searchable model picker with
				// explicit inherit/default handling. Auditor rows write
				// auditor.provider/auditor.model; Oracle rows write
				// oracle.provider/oracle.model.
				const pairRoot = row.path?.[0] === "oracle" ? "oracle" : row.path?.[0] === "auditor" ? "auditor" : undefined;
				const pairPrefix = pairRoot ? [pairRoot] : [];
				const configuredBase = pairRoot === "oracle"
					? [snapshot.value.oracle?.provider, snapshot.value.oracle?.model].filter(Boolean).join("/")
					: pairRoot === "auditor"
						? configuredAuditorModelKey(snapshot.value.auditor ?? {})
						: undefined;
				const configured = configuredBase || undefined;
				const session = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
				const choices = buildAuditorModelChoices(ctx.modelRegistry.getAvailable(), configured, session);
				const filter = await ctx.ui.input("Filter auditor models (provider/id/name; blank = all)", "");
				if (filter === undefined) continue;
				const filtered = filterAuditorModelChoices(choices, filter);
				const picked = await ctx.ui.select("Select auditor model", filtered.map((choice: AuditorChoice) => choice.label));
				if (!picked) continue;
				const choice = filtered.find((candidate: AuditorChoice) => candidate.label === picked);
				if (!choice) continue;
				if (choice.kind === "default") {
					for (const key of ["provider", "model"] as const) {
						if (valueAtPath(localLayer, [...pairPrefix, key]) !== undefined) applyMutation(scope, { op: "unset", path: [...pairPrefix, key] });
					}
					continue;
				}
				let providerValue: string;
				let modelValue: string;
				if (choice.kind === "manual") {
					const input = await ctx.ui.input("Set auditor provider/model", configured ?? "provider/model");
					if (input === undefined) continue;
					const parsed = parseManualAuditorModel(input);
					if ("error" in parsed) {
						ctx.ui.notify(parsed.error, "warning");
						continue;
					}
					providerValue = parsed.provider;
					modelValue = parsed.model;
				} else {
					providerValue = choice.provider;
					modelValue = choice.model;
				}
				if (applyMutation(scope, { op: "set", path: [...pairPrefix, "provider"], value: providerValue })) {
					applyMutation(scope, { op: "set", path: [...pairPrefix, "model"], value: modelValue });
				}
			}
		} finally {
			core.state.exitModal();
		}
	}
	/**
	 * `/goal-clear` step 2: offer to roll the workspace back to this goal's
	 * baseline, before archival (archival removes the baseline).
	 *
	 * Silent no-op when there is no baseline, collection is off, or nothing is
	 * restorable — the clear path then behaves exactly as it did before. The
	 * rollback is deliberately hard to trigger by accident: the default answer is
	 * "no", and nothing touches the worktree until the backup is fully on disk.
	 */
	async function offerClearRollback(ctx: ExtensionContext, goalId: string): Promise<void> {
		try {
			const settings = loadGoalSettings(ctx.cwd);
			if ((settings.auditor?.changeManifest ?? "auto") === "off") return;
			const baseline = readChangeBaseline(ctx, goalId);
			if (!baseline) return;
			const plan = planRollback(await computeChangeDelta(baseline));
			if (plan.restoreCount + plan.deleteCount === 0) return;

			const choice = await ctx.ui.select("Roll back this goal's workspace changes?", [
				"No — clear and keep all workspace changes (default)",
				`Yes — restore ${plan.restoreCount} file(s) and delete ${plan.deleteCount} new file(s)`,
			]);
			if (!choice || !choice.startsWith("Yes")) return;

			// Fail-closed: the worktree is only touched after the whole backup exists.
			const backup = await writeRollbackBackup(ctx, plan);
			if (!backup.ok) {
				ctx.ui.notify(
					`Rollback skipped: ${backup.reason ?? "the backup could not be written"}. No file was modified; the goal is still cleared.`,
					"warning",
				);
				return;
			}

			const results = await executeRollback(plan);
			const failed = results.some((result) => result.failures.length > 0);
			ctx.ui.notify(formatRollbackReport(plan, results, backup.dir), failed ? "warning" : "info");
		} catch (error) {
			// A failed rollback must never block clearing the goal.
			ctx.ui.notify(
				`Rollback skipped: ${error instanceof Error ? error.message : String(error)}. The goal is still cleared.`,
				"warning",
			);
		}
	}

	async function handleGoalClear(ctx: ExtensionContext, workflow?: GoalWorkflowClearHooks): Promise<boolean | void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		workflow?.assertCurrent();
		if (!workflow && !core.state.goal && otherOpenGoalCount(core.state.goalsById, null) > 0) {
			const selected = await chooseOpenGoal(ctx, "Clear which open goal?");
			if (!selected) return;
		}
		if (!core.state.goal) {
			ctx.ui.notify(clearGoalCommandMessage({ archived: false }), "warning");
			return;
		}
		// Snapshot the selected goal id and focus revision before asking.
		const target = core.state.goal;
		const focusToken = core.state.focusToken(target.id);
		// Headless behavior is explicit: guidance without mutation. Clearing
		// requires an interactive confirmation (follow-up Stage 2).
		if (!ctx.hasUI) {
			ctx.ui.notify(`Run ${commandHint("goal-clear", core.loadedCommands)} in an interactive session to confirm clearing: ${oneLineSummary(target)}`, "warning");
			return;
		}
		if (!workflow) {
			const boundClear = routeNativeGoalClear(core, ctx, target.id);
			if (boundClear) return boundClear;
		}
		const confirmed = await ctx.ui.confirm("Clear goal?", oneLineSummary(target));
		if (!confirmed) {
			ctx.ui.notify("Goal clear cancelled.", "info");
			return;
		}
		// Reconcile and validate the same focus token after confirmation, then
		// archive. Cancellation above changes no file, focus entry, ledger
		// entry, or runtime state.
		core.reconcileFocusedGoalFromDisk(ctx);
		if (!core.state.isTokenCurrent(focusToken) || !core.state.goal || core.state.goal.id !== target.id) {
			ctx.ui.notify("Goal changed while confirming; nothing was cleared.", "warning");
			return;
		}
		// Rollback happens before archival: archival (and clearing) removes the
		// baseline that the rollback measures against.
		if (!workflow) await offerClearRollback(ctx, target.id);
		else {
			workflow.assertCurrent();
			if (!(await workflow.beforeArchive())) return false;
			core.reconcileFocusedGoalFromDisk(ctx);
			workflow.assertCurrent();
		}
		const archived = core.lifecycle.archive(ctx, "user");
		const didArchive = !!archived;
		if (workflow && !didArchive) throw new Error("Goal-X did not confirm native archival.");
		core.focus.setGoal(null, ctx, true, "cleared");
		// Baseline lifecycle: clearing is terminal. This runs after archival and
		// after the (user-opted) rollback flow that needs the baseline still
		// present, and is idempotent when archival already removed it.
		deleteChangeBaseline(ctx, target.id);
		const msg = clearGoalCommandMessage({ archived: didArchive });
		ctx.ui.notify(msg, didArchive ? "info" : "warning");
		return didArchive;
	}

	async function runGoalTweak(replacement: string, ctx: ExtensionContext): Promise<void> {
		core.reconcileFocusedGoalFromDisk(ctx);
		if (!core.state.goal) {
			if (otherOpenGoalCount(core.state.goalsById, null) > 0) {
				const selected = await chooseOpenGoal(ctx, "Tweak which open goal?");
				if (!selected) return;
			} else {
				ctx.ui.notify(`No goal is set. Use ${commandHint("goal", core.loadedCommands)} to draft one, or ${commandHint("goal-direct", core.loadedCommands)} <objective> to create one immediately.`, "warning");
				return;
			}
		}
		const currentGoal = core.state.goal;
		if (!currentGoal) return;
		if (currentGoal.status === "complete") {
			ctx.ui.notify(`Goal is complete. Use ${commandHint("goal", core.loadedCommands)} to draft a new one, or ${commandHint("goal-direct", core.loadedCommands)} <objective> to create one immediately.`, "warning");
			return;
		}
		const trimmed = replacement.trim();
		if (!trimmed) {
			ctx.ui.notify(`Describe the requested change: ${commandHint("goal-tweak", core.loadedCommands)} <change>, for example remove the token budget`, "info");
			return;
		}
		const max = loadGoalSettings(ctx.cwd).objectiveMaxChars;
		if (trimmed.length > (max ?? 0)) {
			if (max !== undefined && max > 0) {
				ctx.ui.notify(`Requested change exceeds ${max} characters (${trimmed.length}).`, "warning");
				return;
			}
		}
		await startGoalDrafting(core, ctx, "tweak", trimmed, currentGoal);
	}

	// /goal and /sisyphus are the guided default. -direct commands are the explicit bypass.
	define("goal", {
		description: "Draft a regular goal with clarification, task planning, and confirmation.",
		handler: async (rawArgs, ctx) => {
			await startGoalDrafting(core, ctx, "goal", rawArgs);
		},
	});
	define("sisyphus", {
		description: "Draft a Sisyphus goal with clarification, task planning, and confirmation.",
		handler: async (rawArgs, ctx) => {
			await startGoalDrafting(core, ctx, "sisyphus", rawArgs);
		},
	});
	define("goal-cancel", {
		description: "Cancel the in-progress guided draft without creating or modifying a goal.",
		handler: async (_rawArgs, ctx) => {
			if (!hasActiveDraft(core)) {
				ctx.ui.notify("No active draft to cancel.", "info");
				return;
			}
			clearGoalDrafting(core, ctx);
			core.clearContinuationState();
			ctx.ui.notify("Draft cancelled; no goal was created. The execution profile is restored.", "info");
		},
	});
	define("goal-direct", {
		description: "Create and start a regular goal immediately, without drafting.",
		handler: async (rawArgs, ctx) => { await handleDirectGoalSet(rawArgs, ctx, "goal"); },
	});
	define("sisyphus-direct", {
		description: "Create and start a Sisyphus goal immediately, without drafting.",
		handler: async (rawArgs, ctx) => { await handleDirectGoalSet(rawArgs, ctx, "sisyphus"); },
	});
	define("goal-list", {
		description: "List all open goals and the current focus.",
		handler: async (_rawArgs, ctx) => {
			core.reconcileFocusedGoalFromDisk(ctx);
			ctx.ui.notify(buildGoalListText(core.state.goalsById, core.state.focusedGoalId), "info");
			core.updateUI(ctx);
		},
	});
	define("goal-status", {
		description: "Show the unified goal dashboard (read-only). Append \"verbose\" for full detail or \"health\" for storage/runtime checks.",
		handler: async (rawArgs, ctx) => {
			await showGoalStatus(rawArgs ?? "", ctx);
		},
	});
	define("goal-refresh", {
		description: "Re-read goal storage caches (pool, ledger, settings) from disk and report what changed. Picks up external edits to .pi files — no file watchers needed.",
		handler: async (_rawArgs, ctx) => {
			await runGoalRefresh(ctx);
		},
	});
	define("goal-recovery", {
		description: "Read-only storage/recovery report (malformed goal files, malformed ledger lines, stale locks, orphaned snapshot data). Append \"repair\" to remove stale locks and refresh the pool snapshot after confirmation (with backup).",
		handler: async (rawArgs, ctx) => {
			await runGoalRecovery((rawArgs ?? "").trim(), ctx);
		},
	});
	define("goal-focus", {
		description: "Choose which open goal this session focuses on.",
		handler: async (_rawArgs, ctx) => {
			await focusGoalCommand(ctx);
		},
	});
	define("goal-unfocus", {
		description: "Stop focusing the current goal (session only; goal stays open).",
		handler: async (_rawArgs, ctx) => {
			unfocusGoalCommand(core, ctx);
		},
	});
	define("goal-settings", {
		description: "Goal settings and controls; accepts controls for commands, keys and pause order.",
		handler: async (rawArgs, ctx) => {
			if (rawArgs.trim() === "controls") await showGoalControls(core, ctx);
			else await handleSettingsMenu(ctx);
		},
	});
	define("goal-tweak", {
		description: "Revise the current goal or its token budget with confirmation.",
		handler: async (rawArgs, ctx) => {
			await runGoalTweak(rawArgs, ctx);
		},
	});
	define("goal-clear", {
		description: "Archive the current goal after confirmation (user-owned abandonment).",
		handler: async (_rawArgs, ctx) => {
			await handleGoalClear(ctx);
		},
	});
	define("goal-pause", {
		description: "Pause the currently running goal and stop its turn.",
		handler: async (_rawArgs, ctx) => {
			await handleGoalPause(ctx);
		},
	});
	define("goal-resume", {
		description: "Resume and renew the autonomous-run allowance; append an optional message to continue with it.",
		handler: async (rawArgs, ctx) => {
			await handleGoalResume(rawArgs, ctx);
		},
	});
	const configured = registerRoots ? loadGoalSettings(process.cwd()).commands : core.loadedCommands;
	const problems = commandProblems(configured);
	core.loadedCommands = problems.length ? undefined : configured;
	core.controlWarnings = problems;
	const routes = commandRoutes(core.loadedCommands);
	core.invokeGoalCommand = async (id, args, ctx) => {
		const action = actions.get(id);
		if (!action) return;
		if (id === "goal-resume" && args.trim()) return action.handler(args, ctx); // Only the actual picker is modal.
		core.state.enterModal();
		try { await action.handler(args, ctx); }
		finally { core.state.exitModal(); }
	};
	const handlers = { pause: handleGoalPause, resume: resumeWorkflowGoal, clear: handleGoalClear, invoke: core.invokeGoalCommand };
	if (!registerRoots) return handlers;
	const roots = [...actions.keys()].flatMap(id => commandPaths(core.loadedCommands, id).map(route => route.split(" ")[0]!));
	for (const root of new Set([...roots, "goal-settings"])) {
		const rootRoutes = routes.filter(route => route.path.split(" ")[0] === root);
		const direct = rootRoutes.find(route => route.path === root);
		pi.registerCommand(root, {
			description: direct ? actions.get(direct.id)!.description : `Goal actions: ${rootRoutes.map(route => route.path.slice(root.length + 1)).join(", ")}`,
			getArgumentCompletions: prefix => rootRoutes.filter(route => route.path !== root && route.path.slice(root.length + 1).startsWith(prefix)).map(route => ({ value: route.path.slice(root.length + 1), label: route.path.slice(root.length + 1), description: GOAL_COMMANDS.find(([id]) => id === route.id)![1] })),
			handler: async (args, ctx) => {
				const match = matchCommandRoute(routes, root, args);
				if (match) await core.invokeGoalCommand!(match.id, match.args, ctx);
				else ctx.ui.notify(`Choose a goal command: ${rootRoutes.map(route => `/${route.path}`).join(", ")}`, "info");
			},
		});
	}

	return handlers;
}

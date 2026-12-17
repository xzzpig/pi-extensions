import { GOAL_PROGRESS_TOOL_NAMES } from "./goal-tool-names.ts";
import { oneLineSummary } from "./goal-render.ts";
import { AUDIT_FEEDBACK_REFERENCE, auditReportExcerpt, AUDIT_REPORT_POINTER } from "./fork-audit-scope.ts";
import { restoreDisplayUsage, usageAnchor } from "./goal-model-display.ts";
import { goalCardCoordination } from "./goal-audit-supervisor-handoff.ts";
import { t } from "./i18n/index.ts";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text, type Component } from "@earendil-works/pi-tui";
import { commandInstructions, type GoalCommands } from "./goal-controls.ts";
import {
	formatDuration,
	formatTokenValue,
	statusLabel,
	truncateText,
} from "./goal-display.ts";
import { buildTaskSummary } from "./goal-policy.ts";
import { countTaskSubtree } from "./goal-task-count.ts";
import { latestAuditorResultForGoal, latestAuditForGoal, latestEventsForGoal, type GoalLedgerEvent } from "./goal-ledger.ts";
import { extractGoalIdFromInjectedMessage } from "./goal-messages.ts";
import {
	asRecord,
	summarizeGoal,
	type GoalDraftOutcome,
	type GoalEventDetails,
	type GoalEventKind,
	type GoalMode,
	type GoalRecord,
	type GoalStateEntry,
	type GoalStatus,
	type GoalTask,
} from "./goal-record.ts";

export const STATE_ENTRY = "pi-goal-state";
export const FOCUS_ENTRY = "pi-goal-focus";
export const GOAL_EVENT_ENTRY = "pi-goal-event";
export const GOAL_STATE_EVENT_ENTRY = "pi-goal-state-event";
/** Full goal-context message: objective + contract + lifecycle policy + task tree. */
export const GOAL_CONTEXT_EVENT_ENTRY = "pi-goal-context-event";
/** One-shot steering notes that are not per-turn state (e.g. unfocused notice). */
export const GOAL_STEERING_EVENT_ENTRY = "pi-goal-steering-event";
export const GOAL_AUDIT_ENTRY = "pi-goal-audit-event";
export const COMPLETE_STATUS = "complete";
/**
 * Tools that count as "real work" toward the active goal. If a non-tool-use
 * turn ends without any of these having been called, we DO NOT queue the next
 * autoContinue — the agent was just chatting. This stops infinite chat loops.
 */
export const GOAL_PROGRESS_TOOL_SET = new Set<string>(GOAL_PROGRESS_TOOL_NAMES);

// ---------- summaries ----------

function usageLines(goal: Pick<GoalRecord, "usage">): string[] {
	return [
		`Time spent: ${formatDuration(goal.usage.activeSeconds)}`,
		`Tokens used: ${formatTokenValue(goal.usage.tokensUsed)}`,
	];
}

/**
 * One-line summary of what the independent auditor's child session spent.
 *
 * This is a separate account from `goal.usage.tokensUsed`, which only tracks
 * this session's own turns: the delegated audit runs in its own child session,
 * so its spend is recorded in the ledger (`audit_usage`) and shown on the audit
 * card instead of changing the goal's token budget.
 */
export function formatAuditUsage(usage: { tokens: number; costUsd: number; turns?: number }): string {
	const turns = Math.max(0, Math.floor(usage.turns ?? 0));
	let turnLabel = "";
	if (turns > 0) turnLabel = turns === 1 ? ` · ${turns} turn` : ` · ${turns} turns`;
	return `Audit cost: $${Math.max(0, usage.costUsd).toFixed(4)} · ${formatTokenValue(usage.tokens)}${turnLabel}`;
}

export function detailedSummary(goal: GoalRecord | null, commands?: GoalCommands): string {
	if (!goal) return commandInstructions("No goal is set. Use /goal <objective> or /sisyphus <objective> to start immediately.", commands);
	const lines = [
		`Goal: ${goal.objective}`,
		`Status: ${statusLabel(goal)}`,
		`Auto-continue: ${goal.autoContinue ? "on" : "off"}`,
		...usageLines(goal),
	];
	if (goal.sisyphus) {
		lines.push("Mode: Sisyphus (prompt/criteria variant; shared goal lifecycle)");
	}
	if (goal.taskList) {
		const taskSummary = buildTaskSummary(goal.taskList);
		lines.push(`Tasks: ${taskSummary}`);
		// Find first pending task at any depth (BFS)
		const queue = [...(goal.taskList.tasks ?? [])];
		let firstPending: { id: string; title: string } | undefined;
		while (queue.length > 0 && !firstPending) {
			const t = queue.shift()!;
			if (t.status === "pending") firstPending = t;
			else if (t.subtasks) queue.push(...t.subtasks);
		}
		if (firstPending) {
			lines.push(`Next pending task: ${firstPending.id} — ${firstPending.title}`);
		}
	}
	if (goal.activePath) lines.push(`File: ${goal.activePath}`);
	if (goal.archivedPath) lines.push(`Archive: ${goal.archivedPath}`);
	if (goal.stopReason) lines.push(`Stop reason: ${goal.stopReason}`);
	if (goal.pauseReason) lines.push(`Agent pause reason: ${goal.pauseReason}`);
	if (goal.pauseSuggestedAction) lines.push(`Agent suggests: ${goal.pauseSuggestedAction}`);
	return lines.join("\n");
}

// ---------- entry / render helpers ----------

export function goalDetails(goal: GoalRecord | null, resultDetail?: string, draftOutcome?: GoalDraftOutcome): GoalStateEntry {
	return {
		version: 3,
		goal: goal ? summarizeGoal(goal) : null,
		...(resultDetail ? { resultDetail } : {}),
		...(draftOutcome ? { draftOutcome } : {}),
	};
}

export function reportDetails(goal: GoalRecord | null, text: string): GoalStateEntry {
	const details = goalDetails(goal);
	if (goal) details.usageAnchor = usageAnchor(text, goal);
	return details;
}

export function renderGoalResult(result: { details?: unknown; content: Array<{ type: string; text?: string }> }, options: { expanded?: boolean } | undefined, theme: Theme): Text {
	// Minimal fork seam: one call supplies the verbatim text (record stripped only
	// when a structured record exists) and the card suffix; with no record both are
	// unchanged/empty, so upstream rendering stays byte-identical.
	const first = result.content.find((item) => item.type === "text" && typeof item.text === "string");
	const card = goalCardCoordination(result, first?.text ?? "", options?.expanded === true);
	const firstText = card.text;
	const out = (text: string, ..._legacy: unknown[]) => new Text(text + card.suffix, 0, 0);
	const details = result.details as GoalStateEntry | undefined;
	const displayText = details && typeof details === "object" && details.goal?.usage
		? restoreDisplayUsage(firstText, details, usageLines(details.goal).join("\n"))
		: firstText;
	if (details && typeof details === "object" && "resultDetail" in details && details.resultDetail && options?.expanded) {
		// E7: the collapsed heading stays byte-identical; the full reason is one
		// keystroke away in the expanded tool-result detail view.
		return out(`${displayText}\n${details.resultDetail}`, 0, 0);
	}
	if (!details || typeof details !== "object" || !("goal" in details)) {
		return out(firstText, 0, 0);
	}
	// Draft proposals carry no goal record, so the decision (reject/cancel)
	// and the reason the user typed in the dialog must come from the details.
	// The collapsed heading surfaces them directly; expanded already shows the
	// full agent-facing text with the verbatim reason.
	const draftDecision = details.draftOutcome?.decision === "cancelled" || details.draftOutcome?.decision === "refining"
		? details.draftOutcome.decision
		: null;
	if (draftDecision) {
		if (options?.expanded) return out(firstText, 0, 0);
		if (draftDecision === "cancelled") {
			return out(theme.fg("accent", "Goal draft cancelled — no goal was created"), 0, 0);
		}
		const reason = details.draftOutcome?.reason?.trim();
		if (!reason) return out(theme.fg("accent", "Goal draft rejected — no reason given"), 0, 0);
		return out(
			theme.fg("accent", "Goal draft rejected — reason:") + "\n" + theme.fg("toolOutput", truncateText(reason, 300)),
			0,
			0,
		);
	}
	if (
		firstText.startsWith("Goal audit ")
		|| firstText.startsWith("Goal completion rejected")
		|| firstText.startsWith("Goal complete.")
		|| firstText.startsWith("Goal paused.")
		|| firstText.startsWith("Goal aborted.")
		|| firstText.startsWith("Goal confirmed and created.")
	) {
		return out(displayText, 0, 0);
	}
	return out(theme.fg("accent", "Goal ") + theme.fg("muted", oneLineSummary(details.goal)), 0, 0);
}

/** A plain text tool result carrying the goal state; `terminate` is included only when given. */
export function goalTextResult(text: string, goal: GoalRecord | null, terminate?: boolean) {
	return { content: [{ type: "text" as const, text }], details: goalDetails(goal), ...(terminate === undefined ? {} : { terminate }) };
}

const GOAL_STATUSES = ["active", "paused", "blocked", "budget_limited", "complete"] as const;

function normalizeGoalEventDetails(value: unknown): GoalEventDetails {
	const raw = asRecord(value);
	// "checkpoint" is the only kind writers emit today; "stale" remains a
	// legacy read for historical checkpoint entries.
	const kind: GoalEventKind = raw?.kind === "stale" ? "stale" : "checkpoint";
	const goalId = typeof raw?.goalId === "string" ? raw.goalId : "unknown";
	const focus: GoalMode | undefined = raw?.focus === "sisyphus" ? "sisyphus" : raw?.focus === "goal" ? "goal" : undefined;
	const known = (value: unknown): value is GoalStatus => typeof value === "string" && (GOAL_STATUSES as readonly string[]).includes(value);
	const status = known(raw?.status) ? raw.status : undefined;
	const currentStatus =
		known(raw?.currentStatus)
			? raw.currentStatus
			: raw?.currentStatus === null
				? null
				: undefined;
	return {
		kind,
		goalId,
		status,
		objective: typeof raw?.objective === "string" ? raw.objective : undefined,
		timestamp: typeof raw?.timestamp === "number" ? raw.timestamp : undefined,
		currentGoalId: typeof raw?.currentGoalId === "string" || raw?.currentGoalId === null ? raw.currentGoalId : undefined,
		currentStatus,
		focus,
	};
}

export interface GoalAuditEventDetails {
	phase: "started" | "approved" | "rejected" | "skipped";
	goalId: string;
	auditor?: string;
}

function eventStatusLabel(status: GoalStatus): string {
	return status === "active" ? t("active") : status === "paused" ? t("paused") : status === "blocked" ? t("blocked") : status === "budget_limited" ? t("budget limited") : t("complete");
}

export function renderGoalEvent(message: { details?: GoalEventDetails }, options: { expanded: boolean }, theme: Theme): Text {
	const details = normalizeGoalEventDetails(message.details);
	const label = details.kind === "stale" ? t("stale checkpoint") : t("checkpoint");
	if (!options.expanded) {
		return new Text(theme.fg("customMessageLabel", `${t("Goal")} `) + theme.fg("customMessageText", label), 0, 0);
	}
	const lines = [t("Status: {status}", { status: details.status === "active" ? t("running") : details.status ? eventStatusLabel(details.status) : t("unknown") })];
	if (details.objective) lines.push(t("Objective: {objective}", { objective: details.objective }));
	lines.push(t("Goal id: {id}", { id: details.goalId }));
	if (details.currentGoalId || details.currentStatus) {
		const current = details.currentGoalId ?? t("none");
		lines.push(details.currentStatus
			? t("Current: {goal} ({status})", { goal: current, status: eventStatusLabel(details.currentStatus) })
			: t("Current: {goal}", { goal: current }));
	}
	return new Text(
		theme.fg("customMessageLabel", `${t("Goal")} ${label}`) + "\n" + theme.fg("customMessageText", lines.join("\n")),
		0,
		0,
	);
}

/** An audit result is the auditor's own Markdown report, so it is drawn as Markdown. */
export function renderGoalAuditEvent(message: { content?: unknown; details?: GoalAuditEventDetails }, _options: { expanded: boolean }, theme: Theme): Component {
	const phase = message.details?.phase ?? "started";
	const label = phase === "approved" ? t("Goal audit approved") : phase === "rejected" ? t("Goal audit rejected") : phase === "skipped" ? t("Goal audit skipped") : t("Goal audit started");
	const content = typeof message.content === "string" ? message.content : t("{heading}.", { heading: label });
	const heading = theme.fg("customMessageLabel", label);
	if (phase !== "approved" && phase !== "rejected") return new Text(heading + "\n" + theme.fg("customMessageText", content), 0, 0);
	const body = new Container();
	body.addChild(new Text(heading, 0, 0));
	body.addChild(new Markdown(content, 0, 0, getMarkdownTheme(), { color: text => theme.fg("customMessageText", text) }));
	return body;
}

export function goalEventMessageId(message: { customType?: string; details?: unknown; content?: unknown }): string | null {
	if (message.customType !== GOAL_EVENT_ENTRY) return null;
	const details = asRecord(message.details);
	const goalId = details && typeof details.goalId === "string" ? details.goalId : null;
	if (goalId) return goalId;
	return typeof message.content === "string" ? extractGoalIdFromInjectedMessage(message.content) : null;
}

export function isAbortedAssistantMessage(message: unknown): boolean {
	const raw = asRecord(message);
	return raw?.role === "assistant" && raw.stopReason === "aborted";
}

export function isErrorAssistantMessage(message: unknown): boolean {
	const raw = asRecord(message);
	return raw?.role === "assistant" && raw.stopReason === "error";
}

/**
 * Transient provider failures are safe for goal-level recovery backoff:
 * Pi-declared network errors plus HTTP 429/5xx-style outages surfaced by
 * providers (429 rate limits, 503 server_error, HTTP/2 PROTOCOL_ERROR,
 * "Endpoint is unavailable", overloaded, gateway failures). Deliberately excludes auth and
 * malformed-request failures (and quota/billing text), which retrying
 * cannot fix.
 */
const TRANSIENT_PROVIDER_ERROR_RE = new RegExp(
	[
		"\\bnetwork[_\\s-]?error\\b",
		"\\bprotocol[_\\s-]?error\\b",
		"\\bserver[_\\s]?error\\b",
		"\\bfinish[_\\s-]?reason:\\s*error\\b",
		"\\b(?:429|499|502|503|504|529)\\b",
		"\\brate[_\\s-]?limited\\b",
		"\\brate[_\\s-]?limit\\b",
		"\\btoo many requests\\b",
		"\\bservice unavailable\\b",
		"\\bbad gateway\\b",
		"\\bgateway timeout\\b",
		"\\bupstream request failed\\b",
		"\\bendpoint is unavailable\\b",
		"\\boverloaded[_\\s]?error\\b",
	].join("|"),
	"i",
);

/** Quota/billing exhaustion is deterministic; retrying cannot fix it. */
const NON_TRANSIENT_PROVIDER_ERROR_RE = new RegExp(
	[
		"\\binsufficient[_\\s]?quota\\b",
		"\\bout of budget\\b",
		"\\bquota exceeded\\b",
		"\\bbilling\\b",
		"GoUsageLimitError",
		"FreeUsageLimitError",
	].join("|"),
	"i",
);

/** A transient provider failure is safe for the bounded goal backoff. */
export function isNetworkErrorAssistantMessage(message: unknown): boolean {
	if (!isErrorAssistantMessage(message)) return false;
	const raw = asRecord(message);
	const details = [raw?.rawStopReason, raw?.errorMessage]
		.filter((value): value is string => typeof value === "string")
		.join(" ");
	// Quota/billing exhaustion is deterministic and must never be retried.
	if (NON_TRANSIENT_PROVIDER_ERROR_RE.test(details)) return false;
	return TRANSIENT_PROVIDER_ERROR_RE.test(details);
}

/**
 * Fork seam: the built-in quota/billing deny list for a provider-error text.
 * Fork-only recovery code calls this so an operator-configured recoverable
 * pattern can never override a deterministic quota/billing failure
 * (openspec change configure-goal-provider-error-recovery).
 */
export function isNonTransientProviderErrorText(text: string): boolean {
	return NON_TRANSIENT_PROVIDER_ERROR_RE.test(text);
}

export function isToolUseAssistantMessage(message: unknown): boolean {
	const raw = asRecord(message);
	return raw?.role === "assistant" && raw.stopReason === "toolUse";
}

export function hasAbortedAssistantMessage(messages: unknown[]): boolean {
	return messages.some(isAbortedAssistantMessage);
}

export function hasErrorAssistantMessage(messages: unknown[]): boolean {
	return messages.some(isErrorAssistantMessage);
}

export function hasNetworkErrorAssistantMessage(messages: unknown[]): boolean {
	return messages.some(isNetworkErrorAssistantMessage);
}

export function usageChannelTokens(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	return Math.max(0, Math.trunc(value));
}

export function assistantTurnTokens(message: unknown): number {
	const raw = asRecord(message);
	if (!raw || raw.role !== "assistant") return 0;
	const usage = asRecord(raw.usage);
	if (!usage) return 0;
	return usageChannelTokens(usage.input) + usageChannelTokens(usage.output);
}

export function isMeaningfulProgressToolCall(toolName: string, args: unknown): boolean {
	if (!GOAL_PROGRESS_TOOL_SET.has(toolName)) return false;
	if (toolName === "read") {
		const path = asRecord(args)?.path;
		if (typeof path === "string" && (path === ".pi/goals" || path.startsWith(".pi/goals/"))) return false;
	}
	if (toolName === "bash") {
		const command = asRecord(args)?.command;
		if (typeof command === "string" && /^\s*echo\b/.test(command)) return false;
	}
	return true;
}

/**
 * E1: per-goal history block (last audit verdict + recent lifecycle events)
 * surfaced by get_goal and /goal-status; the ledger already records it.
 */
export function buildGoalHistoryBlock(goal: GoalRecord | null, ledgerEvents: GoalLedgerEvent[]): string {
	if (!goal) return "";
	const lines: string[] = [];
	const audit = latestAuditorResultForGoal(ledgerEvents, goal.id);
	if (latestAuditForGoal(ledgerEvents, goal.id)?.type === "audit_started") lines.push("Latest audit: no recorded result.");
	if (audit) {
		lines.push(`Last audit: ${audit.verdict} (${audit.at.slice(0, 10)}) — ${auditReportExcerpt(audit.report, 90) || "See full report."}`);
		lines.push(`${AUDIT_FEEDBACK_REFERENCE} ${AUDIT_REPORT_POINTER}`);
	}
	const recent = latestEventsForGoal(ledgerEvents, goal.id, 6);
	if (recent.length > 0) {
		lines.push("Recent events:");
		for (const event of recent) {
			lines.push(`  ${event.at.slice(11, 19)} ${event.type}`);
		}
	}
	return lines.join("\n");
}

/**
 * F1: task-detail block mirroring the widget — counts, next pending with
 * contracts, recent completions with evidence. Used by get_goal.
 */
export function buildGoalTaskDetailBlock(goal: GoalRecord): string {
	if (!goal.taskList || goal.taskList.tasks.length === 0) return "";
	const { total, complete, skipped } = countTaskSubtree(goal.taskList.tasks);
	const lines: string[] = [];
	const header = `${complete}/${total} tasks complete${skipped > 0 ? ` (${skipped} skipped)` : ""}`;
	const pending: Array<{ task: GoalTask; depth: number }> = [];
	const recent: GoalTask[] = [];
	(function walk(tasks: GoalTask[], depth: number): void {
		for (const t of tasks) {
			if (t.status === "pending") pending.push({ task: t, depth });
			if (t.status === "complete" && recent.length < 2) recent.push(t);
			if (t.subtasks && t.subtasks.length > 0) walk(t.subtasks, depth + 1);
		}
	})(goal.taskList.tasks, 0);
	lines.push(`Tasks: ${header}`);
	for (const entry of pending.slice(0, 3)) {
		lines.push(`${"  ".repeat(entry.depth)}[ ] ${entry.task.id}: ${entry.task.title}`);
		if (entry.task.verificationContract) lines.push(`${"  ".repeat(entry.depth + 1)}contract: ${entry.task.verificationContract}`);
	}
	if (pending.length > 3) lines.push(`(+${pending.length - 3} more pending — expand the dashboard with Ctrl+Shift+T)`);
	for (const t of recent) {
		lines.push(`[x] ${t.id}: ${t.title}${t.evidence ? ` — ${t.evidence}` : ""}`);
	}
	return lines.join("\n");
}

export function canContinueAfterTurn(ctx: { mode?: string }): boolean {
	return ctx.mode !== "print" && ctx.mode !== "json";
}

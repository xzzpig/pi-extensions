/**
 * Layered global goal settings (clean rewrite of PR #27).
 *
 * Resolution order (per leaf):
 *
 *     environment > project layer > global layer > defaults
 *
 * Fork note: completion-auditor settings live in the nested "auditor" group
 * (agent, provider/model/thinkingLevel, timeout, prompt injections, and
 * definition-level customizations merged into the runtime-registered default
 * goal-auditor). The pre-0.8.0 flat keys (auditorAgent, auditorTimeoutMs,
 * provider, model, thinkingLevel, disabled, changeManifest, changeManifestDepth)
 * keep parsing as deprecated aliases of their auditor.* leaves; the nested
 * spelling always wins within the same file.
 *
 * Files:
 *
 *     global:  ${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-goal-x-settings.json
 *     project: <cwd>/.pi/pi-goal-x-settings.json
 *
 * Overrides: PI_GOAL_GLOBAL_SETTINGS_FILE, PI_GOAL_SETTINGS_FILE, and the
 * per-setting PI_GOAL_* variables.
 *
 * Two distinct types (never one interface for both): GoalSettingsLayer is the
 * SPARSE file content (booleans tri-state, 0 meaningful); GoalSettings is the
 * RESOLVED runtime value with concrete defaults. Layer files are parsed into
 * diagnostics rather than rejected wholesale — unknown keys are reported, and
 * every valid known key still applies.
 *
 * Mutations go through mutateSettingsLayer(): fresh re-read under a filesystem
 * path lock, structured-clone apply, atomic same-dir temp+rename write with
 * mode preservation — concurrent processes never lose each other's keys.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { additiveSetting, hasSettingsPath, mergeSettingsLayers } from "./fork-settings-layers.ts";
import { renameAtomicSync } from "./storage/atomic-rename.ts";
import { GOAL_COMMANDS, GOAL_KEY_ACTIONS, PAUSE_ORDERS, parseCommandPaths, parseGoalKeybinding, type GoalCommands, type GoalKeybinding, type PauseOrder } from "./goal-controls.ts";

export const GOAL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = typeof GOAL_THINKING_LEVELS[number];

// Completion-auditor settings live in a fork-only module (single leaf table).
import {

  AUDITOR_FIELD_BY_KEY,
  AUDITOR_FIELD_BY_SPELLING,
  AUDITOR_FIELDS,
  AUDITOR_PROJECT_RESOURCES_MIGRATION_NOTICE,
  AUDITOR_THINKING_LEVELS,
  type AuditorFieldDescriptor,
  type AuditorFieldKind,
  type AuditorPersistence,
  type AuditorThinkingLevel,
  type AuditorTier,
  AUDITOR_STRICTNESS_LEVELS,
  type AuditorStrictness,
  DEFAULT_AUDITOR_AGENT,
  DEFAULT_AUDITOR_TIMEOUT_MS,
  DEFAULT_CHANGE_MANIFEST_DEPTH,
  type GoalAuditorSettings,
  MAX_AUDITOR_LIST_ITEM_LENGTH,
  MAX_AUDITOR_LIST_ITEMS,
  MAX_AUDITOR_PROFILE_NAME_LENGTH,
  MAX_AUDITOR_SHORT_TEXT_LENGTH,
  MAX_AUDITOR_TEXT_LENGTH,
  MAX_AUDITOR_TIMEOUT_MS,
} from "./goal-auditor-settings.ts";

// Public surface kept stable for the other extensions: the auditor schema now
// lives in the fork-only module, and this file re-exports it unchanged.
export {
  AUDITOR_FIELD_BY_KEY,
  AUDITOR_FIELDS,
  AUDITOR_PROJECT_RESOURCES_MIGRATION_NOTICE,
  AUDITOR_STRICTNESS_LEVELS,
  AUDITOR_THINKING_LEVELS,
  type AuditorFieldDescriptor,
  type AuditorFieldKind,
  type AuditorPersistence,
  type AuditorStrictness,
  type AuditorThinkingLevel,
  type AuditorTier,
  DEFAULT_AUDITOR_AGENT,
  DEFAULT_AUDITOR_TIMEOUT_MS,
  DEFAULT_CHANGE_MANIFEST_DEPTH,
  type GoalAuditorSettings,
  MAX_AUDITOR_LIST_ITEM_LENGTH,
  MAX_AUDITOR_LIST_ITEMS,
  MAX_AUDITOR_PROFILE_NAME_LENGTH,
  MAX_AUDITOR_SHORT_TEXT_LENGTH,
  MAX_AUDITOR_TEXT_LENGTH,
  MAX_AUDITOR_TIMEOUT_MS,
};

// ── sparse keybinding layers ────────────────────────────────────────────────

export interface GoalDashboardKeybindings {
	toggleExpand: GoalKeybinding;
	scrollUp: GoalKeybinding;
	scrollDown: GoalKeybinding;
	scrollPageUp?: GoalKeybinding;
	scrollPageDown?: GoalKeybinding;
	scrollFirst?: GoalKeybinding;
	scrollLast?: GoalKeybinding;
	collapse?: GoalKeybinding;
	up?: GoalKeybinding;
	down?: GoalKeybinding;
	pageUp?: GoalKeybinding;
	pageDown?: GoalKeybinding;
	first?: GoalKeybinding;
	last?: GoalKeybinding;
}
export type GoalDashboardKeybindingsLayer = Partial<GoalDashboardKeybindings>;
export interface GoalKeybindings {
	dashboard: GoalDashboardKeybindings;
	pause?: GoalKeybinding;
	toggleAuditor?: GoalKeybinding;
	interruptAudit?: GoalKeybinding;
	dialog?: Partial<Record<import("./goal-controls.ts").GoalDialogAction, GoalKeybinding>>;
	commands?: Partial<Record<import("./goal-controls.ts").GoalCommandId, GoalKeybinding>>;
}
export interface GoalKeybindingsLayer extends Omit<GoalKeybindings, "dashboard"> {
	dashboard?: GoalDashboardKeybindingsLayer;
}

export const DEFAULT_GOAL_KEYBINDINGS: GoalKeybindings = {
	dashboard: {
		toggleExpand: "ctrl+shift+t",
		scrollUp: "ctrl+shift+up",
		scrollDown: "ctrl+shift+down",
	},
};

/**
 * Default ceiling for a single recovery delay; the escalation ladder
 * plateaus here. Configurable via networkRecovery.maxDelayMs.
 */
export const DEFAULT_NETWORK_RECOVERY_MAX_DELAY_MS = 80_000;

export function formatGoalKeybinding(key: GoalKeybinding | undefined): string {
	if (Array.isArray(key)) return key.length ? key.map(k => formatGoalKeybinding(k)).join(" / ") : "Unbound";
	if (!key) return "Unbound";
	return key.split("+").map((part) => ({
		ctrl: "Ctrl",
		control: "Ctrl",
		shift: "Shift",
		alt: "Alt",
		up: "↑",
		down: "↓",
		left: "←",
		right: "→",
		pageup: "PageUp",
		pagedown: "PageDown",
		home: "Home",
		end: "End",
		enter: "Enter",
		escape: "Esc",
	}[part.toLowerCase()] ?? part.toUpperCase())).join("+");
}

// ── resolved settings (runtime shape) ───────────────────────────────────────

export interface GoalSettingsResolvedShape {
	disableTasks?: boolean;
	disableContracts?: boolean;
	subtaskDepth?: number;
	/**
	 * Nested completion-auditor settings. The resolved runtime value always
	 * carries agent/disabled/changeManifest/changeManifestDepth/warmContext/
	 * strictness with concrete defaults; every other leaf is present only when
	 * configured (absent = default behavior). The pre-0.8.0 flat keys
	 * (auditorAgent, auditorTimeoutMs, provider, model, thinkingLevel,
	 * disabled, changeManifest, changeManifestDepth) parse as deprecated
	 * aliases into this group and no longer exist on the resolved shape.
	 */
	auditor?: GoalAuditorSettings;
	autoSelectSingleGoal?: boolean;
	/** @deprecated Retained for compatibility only; auditor resources now come from the selected agent definition. */
	auditorProjectResources?: boolean;
	/** F5: stall detector timeout in minutes (0 = off). */
	stallTimeoutMinutes?: number;
	maxIdleTurns?: number;
	maxGoalMinutes?: number;
	/** Optional extension-run limit per creation/resume; zero disables, absent inherits (default unlimited). */
	maxAutonomousRuns?: number;
	/**
	 * Report the "Autonomous runs: used/limit" line for a finite run allowance
	 * (default true). The line reports a limit, so it appears exactly when a
	 * finite allowance exists. Display only; enforcement is unaffected.
	 */
	showAutonomousRuns?: boolean;
	/** Include context-window occupancy in new prompt snapshots (off by default). */
	showContextUsage?: boolean;
	strictExecutionContract?: boolean;
	/** Delay repeated executions without recognized work (off by default). */
	idleContinuationBackoff?: boolean;
	/**
	 * Maximum objective length in characters (0/unset = no limit, the
	 * default; >0 caps objectives in create_goal, propose_goal_draft, and
	 * /goal-tweak).
	 */
	objectiveMaxChars?: number;
	/** Keyboard shortcuts for the compact task list and dashboard expansion. */
	keybindings?: GoalKeybindings;
	commands?: GoalCommands;
	pauseOrder?: PauseOrder;
	/** PR #29: suppress the unfocused goal widget + status hint (default false). */
	hideUnfocusedBanner?: boolean;
	/** Deprecated compatibility key: still parsed and persisted, but no longer controls model input (openspec change silence-unfocused-goal-prompts). */
	hideUnfocusedPrompt?: boolean;
	goalsRoot?: string;
	/** Issue #26: opt-in read-only blocker Oracle configuration (sparse). */
	oracle?: GoalOracleSettingsLayer;
	/**
	 * Goal-level provider-error recovery backoff (sparse). maxAttempts 0 or
	 * unset = unbounded retry (default); maxDelayMs caps the delay plateau.
	 */
	networkRecovery?: GoalNetworkRecoverySettingsLayer;
}

// Resolved Oracle settings are attached to the resolved runtime shape below
// (see ResolvedGoalOracleSettings).

/**
 * Issue #26: sparse per-leaf Oracle settings. Every leaf inherits
 * independently (project > global > default); enabled defaults false.
 */
export interface GoalOracleSettingsLayer {
	enabled?: boolean;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	projectResources?: boolean;
	maxFailedAttemptsPerBlocker?: number;
}

export interface ResolvedGoalOracleSettings {
	enabled: boolean;
	provider?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	projectResources: boolean;
	maxFailedAttemptsPerBlocker: number;
}

/** Sparse per-leaf network-recovery settings (maxAttempts 0 = unbounded). */
export interface GoalNetworkRecoverySettingsLayer {
	maxAttempts?: number;
	maxDelayMs?: number;
	/**
	 * Extra provider-error text treated as recoverable: literal, case-insensitive
	 * substrings. The list is the whole fork extension, so `[]` means "built-in
	 * classification only" (openspec change configure-goal-provider-error-recovery).
	 */
	recoverableErrors?: string[];
}

/** Resolved network-recovery settings (concrete defaults). */
export interface ResolvedGoalNetworkRecoverySettings {
	maxAttempts: number;
	maxDelayMs: number;
	recoverableErrors: string[];
}

/**
 * Sparse settings layer: exactly what a settings FILE may contain. Every
 * field optional; explicit false/0 preserved so lower layers can override
 * higher ones. Never passed to prompt/runtime code — that consumes the
 * resolved GoalSettings below.
 */
export interface GoalSettingsLayer extends GoalSettingsResolvedShape {}

/**
 * Fully resolved runtime settings (defaults filled). Exported as an alias for
 * compatibility: all existing consumers keep importing GoalSettings.
 */
export interface ResolvedGoalSettingsShape extends GoalSettingsResolvedShape {
	/** Issue #26: resolved opt-in blocker Oracle configuration. */
	oracle?: ResolvedGoalOracleSettings;
	/** Resolved goal-level provider-error recovery configuration. */
	networkRecovery?: ResolvedGoalNetworkRecoverySettings;
}

export type ResolvedGoalSettings = ResolvedGoalSettingsShape;

/** Compatibility alias: runtime code keeps importing GoalSettings. */
export type GoalSettings = ResolvedGoalSettings;

export const PI_GOAL_SETTINGS_FILE_ENV = "PI_GOAL_SETTINGS_FILE";
export const PI_GOAL_GLOBAL_SETTINGS_FILE_ENV = "PI_GOAL_GLOBAL_SETTINGS_FILE";

const THINKING_LEVELS = new Set<string>(GOAL_THINKING_LEVELS);
const CHANGE_MANIFEST_MODES = new Set(["auto", "off"]);

// ── pure path resolution ────────────────────────────────────────────────────

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Resolve the pi agent dir honoring PI_CODING_AGENT_DIR (absolute or ~-relative to homeDir). */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
	const override = asNonEmptyString(env.PI_CODING_AGENT_DIR);
	if (override) {
		return path.isAbsolute(override) ? path.normalize(override) : path.resolve(homeDir, override);
	}
	return path.join(homeDir, ".pi", "agent");
}

/**
 * Global settings path: PI_GOAL_GLOBAL_SETTINGS_FILE if set (absolute or
 * relative to homeDir), else <agentDir>/pi-goal-x-settings.json.
 */
export function goalGlobalSettingsPath(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
	const override = asNonEmptyString(env[PI_GOAL_GLOBAL_SETTINGS_FILE_ENV]);
	if (override) {
		return path.isAbsolute(override) ? path.normalize(override) : path.resolve(homeDir, override);
	}
	return path.join(resolveAgentDir(env, homeDir), "pi-goal-x-settings.json");
}

/**
 * Project settings path: PI_GOAL_SETTINGS_FILE if set (absolute or relative
 * to cwd), else <cwd>/.pi/pi-goal-x-settings.json.
 */
export function goalSettingsPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
	const override = asNonEmptyString(env[PI_GOAL_SETTINGS_FILE_ENV]);
	if (override) {
		return path.isAbsolute(override) ? override : path.join(cwd, override);
	}
	return path.join(cwd, ".pi", "pi-goal-x-settings.json");
}

export function goalLocalSettingsPath(cwd: string): string {
	return path.join(cwd, ".pi", "pi-goal-x-settings.local.json");
}

// ── diagnostics ─────────────────────────────────────────────────────────────

export type SettingsScope = "global" | "project" | "local";

export type SettingsDiagnosticCode =
	| "invalid_json"
	| "not_object"
	| "unknown_key"
	| "invalid_value"
	| "invalid_nested_key";

export interface SettingsDiagnostic {
	scope: SettingsScope;
	path: string;
	settingPath?: string;
	code: SettingsDiagnosticCode;
	message: string;
}

export interface SettingsLayerRead {
	scope: SettingsScope;
	path: string;
	status: "ok" | "missing" | "invalid";
	layer: GoalSettingsLayer;
	diagnostics: SettingsDiagnostic[];
	fingerprint: string;
}

// ── zero-op cache ───────────────────────────────────────────────────────────

interface SettingsFileCacheEntry {
	/** Missing/malformed file: cached so repeated loads are zero-op too. */
	missing?: boolean;
	read?: SettingsLayerRead;
}

const settingsFileCache = new Map<string, SettingsFileCacheEntry>();

/**
 * Session boundary (session_start / resume): drop the zero-op settings cache
 * so a new session always reads both layers fresh from disk.
 */
export function invalidateGoalSettingsCache(): void {
	settingsFileCache.clear();
	resolvedSettingsCache.length = 0;
}

function invalidateSettingsCachePath(target: string): void {
	for (const scope of ["global", "project", "local"] as const) settingsFileCache.delete(`${scope}:${target}`);
	resolvedSettingsCache.length = 0;
}

// ── leaf parsers (diagnostic-producing, never throwing) ─────────────────────

function asBool(value: unknown): boolean | undefined {
	if (value === true || value === "true") return true;
	if (value === false || value === "false") return false;
	return undefined;
}

function asPositiveInt(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
	if (typeof value === "string") {
		const n = parseInt(value, 10);
		if (!isNaN(n) && n >= 1) return n;
	}
	return undefined;
}

/** Positive-integer-or-zero parser (for settings where 0 = off / no limit). */
function asNonNegativeInt(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
	if (typeof value === "string") {
		const n = parseInt(value, 10);
		if (!isNaN(n) && n >= 0) return n;
	}
	return undefined;
}

/** Positive-integer parser capped at the Node.js timer ceiling. */
function asTimerSafePositiveInt(value: unknown): number | undefined {
	const parsed = asPositiveInt(value);
	if (parsed === undefined || parsed > MAX_AUDITOR_TIMEOUT_MS) return undefined;
	return parsed;
}

function asThinkingLevel(value: unknown): ThinkingLevel | undefined {
	const text = asNonEmptyString(value);
	return text && THINKING_LEVELS.has(text) ? text as ThinkingLevel : undefined;
}

function asChangeManifestMode(value: unknown): "auto" | "off" | undefined {
	const text = asNonEmptyString(value);
	return text && CHANGE_MANIFEST_MODES.has(text) ? text as "auto" | "off" : undefined;
}

function asStrictness(value: unknown): AuditorStrictness | undefined {
	const text = asNonEmptyString(value);
	return text && (AUDITOR_STRICTNESS_LEVELS as readonly string[]).includes(text) ? text as AuditorStrictness : undefined;
}

/** Bounded free-text leaf: trimmed, non-empty, length-capped. */
function asBoundedText(value: unknown, maxLength: number): { text?: string; error?: string } {
	if (typeof value !== "string" || !value.trim()) return { error: "must be a non-empty string" };
	const text = value.trim();
	if (text.length > maxLength) return { error: `must be at most ${maxLength} characters` };
	return { text };
}

/**
 * Profile-selector leaf (auditor.sandbox / auditor.permissionProfile): a
 * validated scalar selector mirroring pi-subagents' fork grammar for sandbox
 * / permission profile names (safe identifier, no surrounding whitespace,
 * never the literal "false", capped at MAX_AUDITOR_PROFILE_NAME_LENGTH). Only
 * the bare name is accepted — inline policy or path components are rejected.
 */
function asProfileName(value: unknown): { name?: string; error?: string } {
	if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
		return { error: "must be a non-empty profile name without surrounding whitespace" };
	}
	if (value === "false") return { error: "must select a named profile; the literal false is not supported" };
	if (value.length > MAX_AUDITOR_PROFILE_NAME_LENGTH) {
		return { error: `must be at most ${MAX_AUDITOR_PROFILE_NAME_LENGTH} characters` };
	}
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)) {
		return { error: "must contain only letters, digits, underscores, or hyphens and start with a letter or digit" };
	}
	return { name: value };
}

/**
 * `networkRecovery.recoverableErrors`: literal provider-error text that goal-level
 * recovery may retry. Reuses the bounded list rules and adds this leaf's own caps
 * (item count, minimum item length); any violation drops the whole list.
 */
function asRecoverableErrorList(value: unknown): { items?: string[]; error?: string } {
	const parsed = asBoundedStringList(value, MAX_RECOVERABLE_ERROR_LENGTH);
	if (parsed.error) return parsed;
	const items = parsed.items!;
	if (items.length > MAX_RECOVERABLE_ERRORS) return { error: `must contain at most ${MAX_RECOVERABLE_ERRORS} items` };
	for (const item of items) {
		if (item.length < MIN_RECOVERABLE_ERROR_LENGTH) return { error: `each item must be at least ${MIN_RECOVERABLE_ERROR_LENGTH} characters` };
	}
	return { items };
}

/** Bounded string-list leaf: arrays of trimmed non-empty strings, size-capped. */
function asBoundedStringList(value: unknown, itemMaxLength: number): { items?: string[]; error?: string } {
	if (!Array.isArray(value)) return { error: "must be an array of strings" };
	if (value.length > MAX_AUDITOR_LIST_ITEMS) return { error: `must contain at most ${MAX_AUDITOR_LIST_ITEMS} items` };
	const items: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string" || !entry.trim()) return { error: "must be an array of non-empty strings" };
		const text = entry.trim();
		if (text.length > itemMaxLength) return { error: `each item must be at most ${itemMaxLength} characters` };
		items.push(text);
	}
	return { items };
}



const ALLOWED_NETWORK_RECOVERY_KEYS = new Set(["maxAttempts", "maxDelayMs", "recoverableErrors"]);
/** `networkRecovery.recoverableErrors` caps; an invalid list is dropped as a whole. */
const MAX_RECOVERABLE_ERRORS = 20;
const MIN_RECOVERABLE_ERROR_LENGTH = 2;
const MAX_RECOVERABLE_ERROR_LENGTH = 120;
const ALLOWED_ORACLE_KEYS = new Set([
	"enabled",
	"provider",
	"model",
	"thinkingLevel",
	"thinking_level",
	"projectResources",
	"maxFailedAttemptsPerBlocker",
]);

/**
 * Parse raw JSON content into a sparse layer plus diagnostics. Unknown keys
 * and invalid values produce diagnostics; they never erase valid known keys
 * in the same file, and this never throws for content problems.
 */
export function parseSettingsLayer(
	raw: unknown,
	scope: SettingsScope,
	filePath: string,
): { layer: GoalSettingsLayer; diagnostics: SettingsDiagnostic[] } {
	const diagnostics: SettingsDiagnostic[] = [];
	const diagnostic = (
		code: SettingsDiagnosticCode,
		message: string,
		settingPath?: string,
	): SettingsDiagnostic => ({ scope, path: filePath, settingPath, code, message });

	if (raw === null || raw === undefined) return { layer: {}, diagnostics };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		diagnostics.push(diagnostic("not_object", "settings file must contain a JSON object"));
		return { layer: {}, diagnostics };
	}
	const record = raw as Record<string, unknown>;
	const layer: GoalSettingsLayer = {};
	// Deprecated flat aliases accumulate here and merge UNDER the nested
	// auditor group after the loop, so the nested spelling wins within the
	// same file regardless of key order.
	const legacyAuditor: GoalAuditorSettings = {};

	for (const [key, value] of Object.entries(record)) {
		switch (key) {
			case "idleContinuationBackoff":
			case "strictExecutionContract":
			case "disableTasks":
			case "disableContracts":
			case "autoSelectSingleGoal":
			case "auditorProjectResources":
			case "hideUnfocusedBanner":
			case "showAutonomousRuns":
			case "showContextUsage":
			case "hideUnfocusedPrompt": {
				const parsed = asBool(value);
				if (parsed === undefined) {
					if (value !== undefined) diagnostics.push(diagnostic("invalid_value", `${key} must be true or false`, key));
				} else {
					layer[key] = parsed;
				}
				break;
			}
			case "disabled": {
				const parsed = asBool(value);
				if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `${key} must be true or false`, key));
				else legacyAuditor.disabled = parsed;
				break;
			}
			case "subtaskDepth": {
				const parsed = asPositiveInt(value);
				if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `${key} must be an integer >= 1`, key));
				else layer.subtaskDepth = parsed;
				break;
			}
			case "maxAutonomousRuns": {
				const n = typeof value === "number" ? value : typeof value === "string" && /^[0-9]+$/.test(value.trim()) ? Number(value) : NaN;
				if (!Number.isSafeInteger(n) || n < 0) diagnostics.push(diagnostic("invalid_value", "maxAutonomousRuns must be a nonnegative safe integer (0 disables automatic continuation)", key));
				else layer.maxAutonomousRuns = n;
				break;
			}
			case "maxIdleTurns":
			case "maxGoalMinutes":
			case "stallTimeoutMinutes":
			case "objectiveMaxChars": {
				const parsed = asNonNegativeInt(value);
				if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `${key} must be an integer >= 0`, key));
				else layer[key] = parsed;
				break;
			}
			case "changeManifest": {
				const parsed = asChangeManifestMode(value);
				if (parsed === undefined) {
					diagnostics.push(diagnostic("invalid_value", `${key} must be one of: auto, off`, key));
				} else {
					legacyAuditor.changeManifest = parsed;
				}
				break;
			}
			case "changeManifestDepth": {
				const parsed = asNonNegativeInt(value);
				if (parsed === undefined) {
					diagnostics.push(diagnostic("invalid_value", `${key} must be an integer >= 0 (0 = no downward scan)`, key));
				} else {
					legacyAuditor.changeManifestDepth = parsed;
				}
				break;
			}
			case "auditorMaxToolCalls": {
				const count = asNonNegativeInt(value);
				if (count === undefined || !Number.isSafeInteger(count)) diagnostics.push(diagnostic("invalid_value", `${key} must be a nonnegative integer`, key));
				else legacyAuditor.maxToolCalls = count;
				break;
			}
			case "auditorTimeoutMinutes": {
				const minutes = asNonNegativeInt(value);
				if (minutes === undefined || minutes * 60_000 > MAX_AUDITOR_TIMEOUT_MS) diagnostics.push(diagnostic("invalid_value", `${key} is outside the supported timer range`, key));
				else if (minutes > 0) legacyAuditor.timeoutMs ??= minutes * 60_000;
				break;
			}
			case "auditorTimeoutMs": {
				const parsed = asTimerSafePositiveInt(value);
				if (parsed === undefined) {
					diagnostics.push(diagnostic("invalid_value", `${key} must be an integer between 1 and ${MAX_AUDITOR_TIMEOUT_MS} (milliseconds)`, key));
				} else {
					legacyAuditor.timeoutMs = parsed;
				}
				break;
			}
			case "goalsRoot": {
				const parsed = asNonEmptyString(value);
				if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `${key} must be a non-empty string`, key));
				else layer.goalsRoot = parsed;
				break;
			}
			case "provider":
			case "model": {
				const parsed = asNonEmptyString(value);
				if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `${key} must be a non-empty string`, key));
				else legacyAuditor[key] = parsed;
				break;
			}
			case "auditorAgent": {
				const parsed = asNonEmptyString(value);
				if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `${key} must be a non-empty string`, key));
				else legacyAuditor.agent = parsed;
				break;
			}
			case "thinkingLevel":
			case "thinking_level": {
				const parsed = asThinkingLevel(value);
				if (parsed === undefined) {
					diagnostics.push(diagnostic("invalid_value", `${key} must be one of: ${[...THINKING_LEVELS].join(", ")}`, key));
				} else {
					legacyAuditor.thinkingLevel = parsed;
				}
				break;
			}
			case "auditor": {
				const parsed = parseAuditorSettingsLayer(value, diagnostic);
				if (parsed.fields) layer.auditor = parsed.fields;
				diagnostics.push(...parsed.diagnostics);
				break;
			}
			case "pauseOrder": {
				if (!PAUSE_ORDERS.some(order => order.id === value)) diagnostics.push(diagnostic("invalid_value", "pauseOrder must be together, goal-first or turn-first", key));
				else layer.pauseOrder = value as PauseOrder;
				break;
			}
			case "commands": {
				if (!value || typeof value !== "object" || Array.isArray(value)) {
					diagnostics.push(diagnostic("invalid_nested_key", "commands must be an object", key)); break;
				}
				const commands: GoalCommands = {};
				for (const [id, routes] of Object.entries(value)) {
					if (!GOAL_COMMANDS.some(([action]) => action === id)) { diagnostics.push(diagnostic("unknown_key", `unknown command action: ${id}`, `commands.${id}`)); continue; }
					const parsed = parseCommandPaths(routes);
					if (!parsed) diagnostics.push(diagnostic("invalid_value", "Expected an array of command paths, or [] to disable", `commands.${id}`));
					else commands[id as keyof GoalCommands] = parsed;
				}
				layer.commands = commands;
				break;
			}
			case "keybindings": {
				const sparse: Record<string, unknown> = {};
				const visit = (record: unknown, prefix: string[], target: Record<string, unknown>): void => {
					if (!record || typeof record !== "object" || Array.isArray(record)) { diagnostics.push(diagnostic("invalid_nested_key", `${prefix.join(".")} must be an object`, prefix.join("."))); return; }
					for (const [name, binding] of Object.entries(record)) {
						const path = [...prefix, name];
						const exact = GOAL_KEY_ACTIONS.some(action => action.path.join(".") === path.join("."));
						if (exact) {
							const parsed = parseGoalKeybinding(binding);
							if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", "Expected a Pi key name, key list, or [] to disable", path.join(".")));
							else target[name] = parsed;
						} else if (GOAL_KEY_ACTIONS.some(action => action.path.slice(0, path.length).join(".") === path.join("."))) {
							const nested: Record<string, unknown> = {}; visit(binding, path, nested); target[name] = nested;
						} else diagnostics.push(diagnostic("unknown_key", `unknown keybinding: ${path.join(".")}`, path.join(".")));
					}
				};
				visit(value, ["keybindings"], sparse);
				// SAFETY: `sparse` is built key-by-key above through the validated
				// parse/normalize path, so its runtime shape is a GoalKeybindings.
				layer.keybindings = sparse as unknown as GoalKeybindings;
				break;
			}
			case "oracle": {
				if (!value || typeof value !== "object" || Array.isArray(value)) {
					diagnostics.push(diagnostic("invalid_nested_key", "oracle must be an object", key));
					break;
				}
				const oracleRecord = value as Record<string, unknown>;
				const oracle: GoalOracleSettingsLayer = {};
				for (const [oKey, oValue] of Object.entries(oracleRecord)) {
					if (!ALLOWED_ORACLE_KEYS.has(oKey)) {
						diagnostics.push(diagnostic("unknown_key", `unknown oracle key: ${oKey}`, `oracle.${oKey}`));
						continue;
					}
					switch (oKey) {
						case "enabled":
						case "projectResources": {
							const parsed = asBool(oValue);
							if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `oracle.${oKey} must be true or false`, `oracle.${oKey}`));
							else oracle[oKey] = parsed;
							break;
						}
						case "provider":
						case "model": {
							const parsed = asNonEmptyString(oValue);
							if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `oracle.${oKey} must be a non-empty string`, `oracle.${oKey}`));
							else oracle[oKey] = parsed;
							break;
						}
						case "thinkingLevel":
						case "thinking_level": {
							const parsed = asThinkingLevel(oValue);
							if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", `oracle.${oKey} must be one of: ${[...THINKING_LEVELS].join(", ")}`, `oracle.${oKey}`));
							else oracle.thinkingLevel = parsed;
							break;
						}
						case "maxFailedAttemptsPerBlocker": {
							const parsed = asPositiveInt(oValue);
							if (parsed === undefined || parsed > 3) {
								diagnostics.push(diagnostic("invalid_value", "oracle.maxFailedAttemptsPerBlocker must be an integer between 1 and 3", `oracle.${oKey}`));
							} else {
								oracle.maxFailedAttemptsPerBlocker = parsed;
							}
							break;
						}
					}
				}
				layer.oracle = oracle;
				break;
			}
			case "networkRecovery": {
				if (!value || typeof value !== "object" || Array.isArray(value)) {
					diagnostics.push(diagnostic("invalid_nested_key", "networkRecovery must be an object", key));
					break;
				}
				const nrRecord = value as Record<string, unknown>;
				const nr: GoalNetworkRecoverySettingsLayer = {};
				for (const [nKey, nValue] of Object.entries(nrRecord)) {
					if (!ALLOWED_NETWORK_RECOVERY_KEYS.has(nKey)) {
						diagnostics.push(diagnostic("unknown_key", `unknown networkRecovery key: ${nKey}`, `networkRecovery.${nKey}`));
						continue;
					}
					if (nKey === "maxAttempts") {
						const parsed = asNonNegativeInt(nValue);
						if (parsed === undefined) diagnostics.push(diagnostic("invalid_value", "networkRecovery.maxAttempts must be an integer >= 0 (0 = unbounded)", `networkRecovery.${nKey}`));
						else nr.maxAttempts = parsed;
					} else if (nKey === "maxDelayMs") {
						const parsed = asNonNegativeInt(nValue);
						if (parsed === undefined || parsed < 1_000) diagnostics.push(diagnostic("invalid_value", "networkRecovery.maxDelayMs must be an integer >= 1000", `networkRecovery.${nKey}`));
						else nr.maxDelayMs = parsed;
					} else {
						const parsed = asRecoverableErrorList(nValue);
						if (parsed.error) diagnostics.push(diagnostic("invalid_value", `networkRecovery.recoverableErrors ${parsed.error}`, `networkRecovery.${nKey}`));
						else nr.recoverableErrors = parsed.items;
					}
				}
				if (Object.keys(nr).length > 0) layer.networkRecovery = nr;
				break;
			}
			default:
				diagnostics.push(diagnostic("unknown_key", `unknown settings key: ${key}`, key));
				break;
		}
	}
	if (Object.keys(legacyAuditor).length > 0) {
		layer.auditor = { ...legacyAuditor, ...layer.auditor };
	}
	return { layer, diagnostics };
}

/**
 * Parse the nested "auditor" settings group. Diagnostics never erase valid
 * sibling leaves, and this never throws for content problems.
 */
function parseAuditorSettingsLayer(
	raw: unknown,
	diagnostic: (code: SettingsDiagnosticCode, message: string, settingPath?: string) => SettingsDiagnostic,
): { fields?: GoalAuditorSettings; diagnostics: SettingsDiagnostic[] } {
	const diagnostics: SettingsDiagnostic[] = [];
	if (raw === null || raw === undefined) return { diagnostics };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		diagnostics.push(diagnostic("invalid_nested_key", "auditor must be an object", "auditor"));
		return { diagnostics };
	}
	const record = raw as Record<string, unknown>;
	const fields: GoalAuditorSettings = {};
	const path = (leaf: string): string => `auditor.${leaf}`;

	for (const [key, value] of Object.entries(record)) {
		const field = AUDITOR_FIELD_BY_SPELLING.get(key);
		if (!field) {
			diagnostics.push(diagnostic("unknown_key", `unknown auditor key: ${key}`, path(key)));
			continue;
		}
		const reject = (detail?: string): void => {
			diagnostics.push(
				diagnostic(
					"invalid_value",
					detail === undefined ? field.invalidMessage : `${field.invalidMessage} ${detail}`,
					path(key),
				),
			);
		};
		const assign = (value_: unknown): void => {
			(fields as Record<string, unknown>)[field.key] = value_;
		};
		switch (field.kind) {
			case "bool": {
				const parsed = asBool(value);
				if (parsed === undefined) reject();
				else assign(parsed);
				break;
			}
			case "strictness": {
				const parsed = asStrictness(value);
				if (parsed === undefined) reject();
				else assign(parsed);
				break;
			}
			case "manifest": {
				const parsed = asChangeManifestMode(value);
				if (parsed === undefined) reject();
				else assign(parsed);
				break;
			}
			case "int": {
				const parsed = asNonNegativeInt(value);
				if (parsed === undefined) reject();
				else assign(parsed);
				break;
			}
			case "timerInt": {
				const parsed = asTimerSafePositiveInt(value);
				if (parsed === undefined) reject();
				else assign(parsed);
				break;
			}
			case "thinkingLevel": {
				const parsed = asThinkingLevel(value);
				if (parsed === undefined) reject();
				else assign(parsed);
				break;
			}
			case "shortText":
			case "text": {
				const parsed = asBoundedText(
					value,
					field.kind === "text" ? MAX_AUDITOR_TEXT_LENGTH : MAX_AUDITOR_SHORT_TEXT_LENGTH,
				);
				if (parsed.error) reject(parsed.error);
				else assign(parsed.text);
				break;
			}
			case "profile": {
				const parsed = asProfileName(value);
				if (parsed.error) reject(parsed.error);
				else assign(parsed.name);
				break;
			}
			case "list": {
				const parsed = asBoundedStringList(value, MAX_AUDITOR_LIST_ITEM_LENGTH);
				if (parsed.error) reject(parsed.error);
				else assign(parsed.items);
				break;
			}
		}
	}
	if (Object.keys(fields).length === 0) return { diagnostics };
	return { fields, diagnostics };
}

/**
 * Legacy strict parse: throws on unknown keys. Kept for callers that want
 * fail-closed parsing of a whole known-shape object (e.g. tests); layered
 * loading uses parseSettingsLayer instead.
 */
export function parseGoalSettings(raw: unknown): GoalSettings {
	const { layer, diagnostics } = parseSettingsLayer(raw, "project", "(inline)");
	const unknown = diagnostics
		.filter((d) => d.code === "unknown_key" && d.settingPath && !d.settingPath.includes("."))
		.map((d) => d.settingPath!);
	if (unknown.length > 0) throw new Error(`Unknown pi-goal-x-settings.json key(s): ${unknown.join(", ")}`);
	return layer as GoalSettings;
}

// ── layer reads (cache-served, zero-op steady state) ───────────────────────

function fingerprintOf(text: string): string {
	// Cheap stable fingerprint: length + simple rolling sum (not security).
	let hash = 2166136261;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function statusFor(diagnostics: SettingsDiagnostic[], hadContent: boolean): "ok" | "missing" | "invalid" {
	if (diagnostics.some((d) => d.code === "invalid_json" || d.code === "not_object")) return "invalid";
	if (!hadContent) return "missing";
	return diagnostics.length > 0 ? "invalid" : "ok";
}

function readSettingsLayerFresh(target: string, scope: SettingsScope): SettingsLayerRead {
	let rawText: string | undefined;
	try {
		rawText = fs.readFileSync(target, "utf8");
	} catch {
		const read: SettingsLayerRead = {
			scope,
			path: target,
			status: "missing",
			layer: {},
			diagnostics: [],
			fingerprint: "missing",
		};
		settingsFileCache.set(`${scope}:${target}`, { read });
		return read;
	}
	let parsed: unknown;
	let diagnostics: SettingsDiagnostic[] = [];
	let layer: GoalSettingsLayer = {};
	try {
		parsed = JSON.parse(rawText);
	} catch {
		const read: SettingsLayerRead = {
			scope,
			path: target,
			status: "invalid",
			layer: {},
			diagnostics: [{ scope, path: target, code: "invalid_json", message: "settings file is not valid JSON" }],
			fingerprint: fingerprintOf(rawText),
		};
		settingsFileCache.set(`${scope}:${target}`, { read });
		return read;
	}
	const result = parseSettingsLayer(parsed, scope, target);
	layer = result.layer;
	diagnostics = result.diagnostics;
	const read: SettingsLayerRead = {
		scope,
		path: target,
		status: statusFor(diagnostics, rawText.trim().length > 0),
		layer,
		diagnostics,
		fingerprint: fingerprintOf(rawText),
	};
	settingsFileCache.set(`${scope}:${target}`, { read });
	return read;
}

/** Cache-served layer read (zero-op in steady state). */
export function readSettingsLayer(target: string, scope: SettingsScope): SettingsLayerRead {
	const cached = settingsFileCache.get(`${scope}:${target}`);
	if (cached?.read) return cached.read;
	if (cached?.missing) {
		return { scope, path: target, status: "missing", layer: {}, diagnostics: [], fingerprint: "missing" };
	}
	return readSettingsLayerFresh(target, scope);
}

/** Load just one layer's sparse config (compat helper over readSettingsLayer). */
export function loadGoalSettingsFileConfig(cwd: string, env: NodeJS.ProcessEnv = process.env): GoalSettings {
	return readSettingsLayer(goalSettingsPath(cwd, env), "project").layer as GoalSettings;
}

// ── resolution with provenance ──────────────────────────────────────────────

export type SettingsSource = "environment" | "local" | "project" | "global" | "default";

export interface ResolvedSetting<T> {
	value: T;
	source: SettingsSource;
	envVar?: string;
}

export interface SettingsSnapshot {
	global: SettingsLayerRead;
	project: SettingsLayerRead;
	local: SettingsLayerRead;
	value: ResolvedGoalSettings;
	provenance: Map<string, ResolvedSetting<unknown>>;
	diagnostics: SettingsDiagnostic[];
}

/**
 * Resolve one settings leaf across layers (environment > project > global > default).
 *
 * SAFETY: callers passing `undefined as unknown as T` for defaultValue rely on
 * the runtime contract that only `=== undefined` is checked — no T-typed
 * operation is ever performed on the default, so the cast cannot misbehave.
 */
function resolveLeaf<T>(args: {
	envValue?: T;
	projectValue?: T;
	globalValue?: T;
	defaultValue: T;
	envVar?: string;
}): ResolvedSetting<T> {
	if (args.envValue !== undefined) {
		return { value: args.envValue, source: "environment", envVar: args.envVar };
	}
	if (args.projectValue !== undefined) return { value: args.projectValue, source: "project" };
	if (args.globalValue !== undefined) return { value: args.globalValue, source: "global" };
	return { value: args.defaultValue, source: "default" };
}



/**
 * Resolve both layers + env into one snapshot with per-leaf provenance.
 * Nested keybindings resolve leaf-by-leaf from the SPARSE layers.
 */
const resolutionEnvKeys = ["PI_GOAL_ROOT", "PI_GOAL_DISABLE_TASKS", "PI_GOAL_DISABLE_CONTRACTS", "PI_GOAL_OBJECTIVE_MAX_CHARS", "PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS", "PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS"] as const;
const resolvedSettingsCache: Array<{global: SettingsLayerRead; project: SettingsLayerRead; local: SettingsLayerRead; environment: Array<string | undefined>; snapshot: SettingsSnapshot}> = [];

function resolvedSettingsSnapshot(cwd: string, env: NodeJS.ProcessEnv): SettingsSnapshot {
	const globalPath = goalGlobalSettingsPath(env);
	const projectPath = goalSettingsPath(cwd, env);
	const global = readSettingsLayer(globalPath, "global");
	const projectFile = readSettingsLayer(projectPath, "project");
	const local = readSettingsLayer(goalLocalSettingsPath(cwd), "local");
	for (const cached of resolvedSettingsCache) {
		if (cached.global === global && cached.project === projectFile && cached.local === local && resolutionEnvKeys.every((key, i) => env[key] === cached.environment[i])) return cached.snapshot;
	}
	const project = { ...projectFile, layer: mergeSettingsLayers(projectFile.layer, local.layer) };

	const provenance = new Map<string, ResolvedSetting<unknown>>();
	const track = <T>(key: string, resolved: ResolvedSetting<T>): T => {
		const combined = additiveSetting(key, [global.layer, projectFile.layer, local.layer]);
		if (combined) resolved = { ...resolved, value: combined.items as T };
		if (resolved.source === "project" && hasSettingsPath(local.layer, key)) resolved = { ...resolved, source: "local" };
		provenance.set(key, resolved as ResolvedSetting<unknown>);
		return resolved.value;
	};

	const envBool = (name: string): boolean | undefined =>
		asBool(env[name]);
	const envInt = (name: string): number | undefined =>
		asNonNegativeInt(env[name]);

	const disableTasks = track("disableTasks", resolveLeaf<boolean>({
		envValue: envBool("PI_GOAL_DISABLE_TASKS"),
		projectValue: project.layer.disableTasks,
		globalValue: global.layer.disableTasks,
		defaultValue: false,
		envVar: "PI_GOAL_DISABLE_TASKS",
	}));
	const disableContracts = track("disableContracts", resolveLeaf<boolean>({
		envValue: envBool("PI_GOAL_DISABLE_CONTRACTS"),
		projectValue: project.layer.disableContracts,
		globalValue: global.layer.disableContracts,
		defaultValue: false,
		envVar: "PI_GOAL_DISABLE_CONTRACTS",
	}));
	const subtaskDepth = track("subtaskDepth", resolveLeaf<number>({
		projectValue: project.layer.subtaskDepth,
		globalValue: global.layer.subtaskDepth,
		defaultValue: 1,
	}));
	// SAFETY: an `undefined` defaultValue only feeds resolveLeaf's "no default"
	// branch; the type parameter stays phantom, so no value of T is ever read.
	// (Legacy flat auditor keys were folded into layer.auditor at parse time,
	// so every leaf below reads the merged per-layer value directly.)
	// SAFETY: phantom default — resolveLeaf only checks === undefined (see its doc).

	// SAFETY: phantom default — resolveLeaf only checks === undefined (see its doc).

	// SAFETY: phantom default — resolveLeaf only checks === undefined (see its doc).

	// One leaf table (fork-only goal-auditor-settings.ts) drives resolution,
	// persistence and the status report; add a leaf there, not here.
	const auditorLeaves: Partial<Record<keyof GoalAuditorSettings, unknown>> = {};
	for (const field of AUDITOR_FIELDS) {
		const resolved = track(
			`auditor.${field.key as string}`,
			resolveLeaf<unknown>({
				projectValue: project.layer.auditor?.[field.key],
				globalValue: global.layer.auditor?.[field.key],
				defaultValue: field.defaultValue,
			}),
		);
		// Presence rules match the previous per-leaf spreads: a defaulted leaf is
		// always present; a text leaf is omitted when empty; everything else is
		// omitted only when unconfigured.
		const isText = field.kind === "shortText" || field.kind === "text";
		if (isText ? Boolean(resolved) : resolved !== undefined) {
			auditorLeaves[field.key] = resolved;
		}
	}
	const autoSelectSingleGoal = track("autoSelectSingleGoal", resolveLeaf<boolean>({
		projectValue: project.layer.autoSelectSingleGoal,
		globalValue: global.layer.autoSelectSingleGoal,
		defaultValue: false,
	}));
	const auditorProjectResources = track("auditorProjectResources", resolveLeaf<boolean>({
		projectValue: project.layer.auditorProjectResources,
		globalValue: global.layer.auditorProjectResources,
		defaultValue: false,
	}));
	const hideUnfocusedBanner = track("hideUnfocusedBanner", resolveLeaf<boolean>({
		projectValue: project.layer.hideUnfocusedBanner,
		globalValue: global.layer.hideUnfocusedBanner,
		defaultValue: false,
	}));
	const showAutonomousRuns = track("showAutonomousRuns", resolveLeaf<boolean>({
		projectValue: project.layer.showAutonomousRuns,
		globalValue: global.layer.showAutonomousRuns,
		defaultValue: true,
	}));
	const showContextUsage = track("showContextUsage", resolveLeaf<boolean>({
		projectValue: project.layer.showContextUsage,
		globalValue: global.layer.showContextUsage,
		defaultValue: false,
	}));
	const hideUnfocusedPrompt = track("hideUnfocusedPrompt", resolveLeaf<boolean>({
		projectValue: project.layer.hideUnfocusedPrompt,
		globalValue: global.layer.hideUnfocusedPrompt,
		defaultValue: false,
	}));
	const goalsRoot = track("goalsRoot", resolveLeaf<string | undefined>({
		envValue: env.PI_GOAL_ROOT, envVar: "PI_GOAL_ROOT",
		projectValue: project.layer.goalsRoot, globalValue: global.layer.goalsRoot, defaultValue: undefined,
	}));
	// Issue #26: Oracle leaves resolve per leaf like every other setting.
	const oracleEnabled = track("oracle.enabled", resolveLeaf<boolean>({
		projectValue: project.layer.oracle?.enabled,
		globalValue: global.layer.oracle?.enabled,
		defaultValue: false,
	}));
	// SAFETY: phantom default — resolveLeaf only checks === undefined (see its doc).
	const oracleProvider = track("oracle.provider", resolveLeaf<string>({
		projectValue: project.layer.oracle?.provider,
		globalValue: global.layer.oracle?.provider,
		defaultValue: undefined as unknown as string,
	}));
	// SAFETY: phantom default — resolveLeaf only checks === undefined (see its doc).
	const oracleModel = track("oracle.model", resolveLeaf<string>({
		projectValue: project.layer.oracle?.model,
		globalValue: global.layer.oracle?.model,
		defaultValue: undefined as unknown as string,
	}));
	// SAFETY: phantom default — resolveLeaf only checks === undefined (see its doc).
	const oracleThinkingLevel = track("oracle.thinkingLevel", resolveLeaf<ThinkingLevel>({
		projectValue: project.layer.oracle?.thinkingLevel,
		globalValue: global.layer.oracle?.thinkingLevel,
		defaultValue: undefined as unknown as ThinkingLevel,
	}));
	const oracleProjectResources = track("oracle.projectResources", resolveLeaf<boolean>({
		projectValue: project.layer.oracle?.projectResources,
		globalValue: global.layer.oracle?.projectResources,
		defaultValue: false,
	}));
	const oracleMaxFailedAttemptsPerBlocker = track("oracle.maxFailedAttemptsPerBlocker", resolveLeaf<number>({
		projectValue: project.layer.oracle?.maxFailedAttemptsPerBlocker,
		globalValue: global.layer.oracle?.maxFailedAttemptsPerBlocker,
		defaultValue: 2,
	}));
	const idleContinuationBackoff = track("idleContinuationBackoff", resolveLeaf<boolean>({projectValue: project.layer.idleContinuationBackoff, globalValue: global.layer.idleContinuationBackoff, defaultValue: false}));
	const strictExecutionContract = track("strictExecutionContract", resolveLeaf<boolean>({
		projectValue: project.layer.strictExecutionContract,
		globalValue: global.layer.strictExecutionContract,
		defaultValue: false,
	}));
	const maxAutonomousRuns = track("maxAutonomousRuns", resolveLeaf<number | undefined>({
		projectValue: project.layer.maxAutonomousRuns,
		globalValue: global.layer.maxAutonomousRuns,
		defaultValue: undefined,
	}));
	const stallTimeoutMinutes = track("stallTimeoutMinutes", resolveLeaf<number>({
		projectValue: project.layer.stallTimeoutMinutes,
		globalValue: global.layer.stallTimeoutMinutes,
		defaultValue: 0,
	}));
	const objectiveMaxChars = track("objectiveMaxChars", resolveLeaf<number>({
		envValue: envInt("PI_GOAL_OBJECTIVE_MAX_CHARS"),
		projectValue: project.layer.objectiveMaxChars,
		globalValue: global.layer.objectiveMaxChars,
		defaultValue: 0,
		envVar: "PI_GOAL_OBJECTIVE_MAX_CHARS",
	}));
	const networkRecoveryMaxAttempts = track("networkRecovery.maxAttempts", resolveLeaf<number>({
		envValue: envInt("PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS"),
		projectValue: project.layer.networkRecovery?.maxAttempts,
		globalValue: global.layer.networkRecovery?.maxAttempts,
		defaultValue: 0,
		envVar: "PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS",
	}));
	const networkRecoveryMaxDelayMs = track("networkRecovery.maxDelayMs", resolveLeaf<number>({
		envValue: envInt("PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS"),
		projectValue: project.layer.networkRecovery?.maxDelayMs,
		globalValue: global.layer.networkRecovery?.maxDelayMs,
		defaultValue: DEFAULT_NETWORK_RECOVERY_MAX_DELAY_MS,
		envVar: "PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS",
	}));
	// Deliberately no env leaf: a list needs a separator contract, and the file
	// layers already cover the case.
	const networkRecoveryRecoverableErrors = track("networkRecovery.recoverableErrors", resolveLeaf<string[]>({
		projectValue: project.layer.networkRecovery?.recoverableErrors,
		globalValue: global.layer.networkRecovery?.recoverableErrors,
		defaultValue: [],
	}));

	const keybindings = { dashboard: {} } as GoalKeybindings;
	for (const action of GOAL_KEY_ACTIONS) {
		const get = (layer: GoalSettingsLayer): GoalKeybinding | undefined => {
			let cursor: unknown = layer;
			for (const key of action.path) cursor = (cursor as Record<string, unknown> | undefined)?.[key];
			return cursor as GoalKeybinding | undefined;
		};
		const resolved = track(action.path.join("."), resolveLeaf<GoalKeybinding>({ projectValue: get(project.layer), globalValue: get(global.layer), defaultValue: action.defaults }));
		let target: Record<string, unknown> = keybindings as GoalKeybindings & Record<string, unknown>;
		const configured = get(project.layer) !== undefined || get(global.layer) !== undefined;
		// Keep the ordinary, uncustomized settings fast path as small as before.
		if (!configured && !(action.path[1] === "dashboard" && ["toggleExpand", "scrollUp", "scrollDown"].includes(action.path[2]!))) continue;
		for (const segment of action.path.slice(1, -1)) target = (target[segment] ??= {}) as Record<string, unknown>;
		target[action.path.at(-1)!] = resolved;
	}
	const commands: GoalCommands = {};
	for (const [id] of GOAL_COMMANDS) commands[id] = track(`commands.${id}`, resolveLeaf<string[]>({ projectValue: project.layer.commands?.[id], globalValue: global.layer.commands?.[id], defaultValue: [id] }));
	const pauseOrder = track("pauseOrder", resolveLeaf<PauseOrder>({ projectValue: project.layer.pauseOrder, globalValue: global.layer.pauseOrder, defaultValue: "together" }));

	const value: ResolvedGoalSettings = {
		disableTasks,
		disableContracts,
		subtaskDepth,
		auditor: auditorLeaves as GoalAuditorSettings,
		autoSelectSingleGoal,
		auditorProjectResources,
		hideUnfocusedBanner,
		showAutonomousRuns,
		showContextUsage,
		hideUnfocusedPrompt,
		goalsRoot,
		maxIdleTurns: track("maxIdleTurns", resolveLeaf({ projectValue: project.layer.maxIdleTurns, globalValue: global.layer.maxIdleTurns, defaultValue: 4 })),
		maxGoalMinutes: track("maxGoalMinutes", resolveLeaf({ projectValue: project.layer.maxGoalMinutes, globalValue: global.layer.maxGoalMinutes, defaultValue: 0 })),
		stallTimeoutMinutes,
		maxAutonomousRuns,
		idleContinuationBackoff,
		strictExecutionContract,
		objectiveMaxChars,
		keybindings,
		...((Object.keys(global.layer.commands ?? {}).length || Object.keys(project.layer.commands ?? {}).length) ? { commands } : {}),
		pauseOrder,
		networkRecovery: {
			maxAttempts: networkRecoveryMaxAttempts,
			maxDelayMs: networkRecoveryMaxDelayMs,
			recoverableErrors: networkRecoveryRecoverableErrors,
		},
		oracle: {
			enabled: oracleEnabled,
			...(oracleProvider ? { provider: oracleProvider } : {}),
			...(oracleModel ? { model: oracleModel } : {}),
			...(oracleThinkingLevel ? { thinkingLevel: oracleThinkingLevel } : {}),
			projectResources: oracleProjectResources,
			maxFailedAttemptsPerBlocker: oracleMaxFailedAttemptsPerBlocker,
		},
	};

	const snapshot = {
		global,
		project: projectFile,
		local,
		value,
		provenance,
		diagnostics: [...global.diagnostics, ...projectFile.diagnostics, ...local.diagnostics],
	};
	if (resolvedSettingsCache.length >= 16) resolvedSettingsCache.shift();
	resolvedSettingsCache.push({global, project: projectFile, local, environment: resolutionEnvKeys.map(key => env[key]), snapshot});
	return snapshot;
}

function copyAuditorSettings(auditor: GoalAuditorSettings): GoalAuditorSettings {
	const copy = { ...auditor };
	for (const key of ["checklist", "checklistExtra", "evidenceRequests", "extensions", "subagentOnlyExtensions", "skills", "skillPath", "tools", "excludeTools", "mcpDirectTools", "defaultReads"] as const) {
		if (copy[key]) copy[key] = [...copy[key]];
	}
	return copy;
}

function copyResolvedSettings(value: ResolvedGoalSettings): ResolvedGoalSettings {
	return {...value,
		...(value.auditor ? {auditor: copyAuditorSettings(value.auditor)} : {}),
		...(value.keybindings ? {keybindings: Object.keys(value.keybindings).length === 1 && Object.values(value.keybindings.dashboard).every(binding => typeof binding === "string")
			? { dashboard: { ...value.keybindings.dashboard } } : structuredClone(value.keybindings)} : {}),
		...(value.commands ? {commands: structuredClone(value.commands)} : {}),
		...(value.networkRecovery ? {networkRecovery: {...value.networkRecovery, recoverableErrors: [...value.networkRecovery.recoverableErrors]}} : {}),
		...(value.oracle ? {oracle: {...value.oracle}} : {}),
	};
}

/** Return caller-owned resolved values and provenance; cached layer reads keep their existing contract. */
export function loadSettingsSnapshot(cwd: string, env: NodeJS.ProcessEnv = process.env): SettingsSnapshot {
	const snapshot = resolvedSettingsSnapshot(cwd, env);
	return {...snapshot, global: structuredClone(snapshot.global), project: structuredClone(snapshot.project), local: structuredClone(snapshot.local), value: copyResolvedSettings(snapshot.value), provenance: new Map(Array.from(snapshot.provenance, ([key, value]) => [key, {...value, value: Array.isArray(value.value) ? [...value.value] : value.value}])), diagnostics: structuredClone(snapshot.diagnostics)};
}

/**
 * Load settings with layered resolution:
 * environment > project > global > defaults.
 */
export function loadGoalSettings(cwd: string, env: NodeJS.ProcessEnv = process.env): GoalSettings {
	return copyResolvedSettings(resolvedSettingsSnapshot(cwd, env).value);
}

// ── conflict-safe scoped mutation ───────────────────────────────────────────

export type SettingsMutation =
	| { op: "set"; path: readonly string[]; value: unknown }
	| { op: "unset"; path: readonly string[] };

export interface MutateSettingsInput {
	scope: SettingsScope;
	cwd: string;
	env?: NodeJS.ProcessEnv;
	mutation: SettingsMutation;
	/** Optional UI validation, run against the fresh layer while its write lock is held. */
	validate?: (next: GoalSettingsLayer, current: GoalSettingsLayer) => void;
}

export class SettingsMutationError extends Error {
	readonly diagnostics?: SettingsDiagnostic[];

	constructor(message: string, diagnostics?: SettingsDiagnostic[]) {
		super(message);
		this.name = "SettingsMutationError";
		this.diagnostics = diagnostics;
	}
}

function sleepMs(ms: number): void {
	const buffer = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(buffer, 0, 0, ms);
}

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

interface PathLock {
	release(): void;
}

/**
 * Generic filesystem path lock (same discipline as the goal lock): atomic
 * create, bounded retries, stale-TTL/dead-pid recovery. Multiple Pi processes
 * may edit the same global file concurrently.
 */
export function acquirePathLock(
	lockPath: string,
	opts: { attempts?: number; retryMs?: number; staleTtlMs?: number } = {},
): PathLock {
	const attempts = opts.attempts ?? 200;
	const retryMs = opts.retryMs ?? 5;
	const ttlMs = opts.staleTtlMs ?? 30_000;
	fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });

	for (let attempt = 0; attempt < attempts; attempt += 1) {
		try {
			fs.writeFileSync(lockPath, payload, { flag: "wx" });
			let released = false;
			return {
				release(): void {
					if (released) return;
					released = true;
					try {
						fs.unlinkSync(lockPath);
					} catch {
						// Already removed by stale recovery elsewhere.
					}
				},
			};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			try {
				const stat = fs.statSync(lockPath);
				let pid: number | undefined;
				try {
					pid = (JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>).pid as number | undefined;
				} catch {
					pid = undefined;
				}
				const stale = Date.now() - stat.mtimeMs > ttlMs || (typeof pid === "number" && !pidAlive(pid));
				if (stale) {
					try {
						fs.unlinkSync(lockPath);
					} catch {
						// Someone else recovered it first; retry.
					}
					continue;
				}
			} catch {
				// Lock vanished between EEXIST and stat (holder released): brief
				// backoff so we never busy-spin against the next holder.
				sleepMs(retryMs);
				continue;
			}
			sleepMs(retryMs);
		}
	}
	throw new SettingsMutationError(`Timed out acquiring the settings lock at ${lockPath}. Another writer may hold it.`);
}

function refuseSymlinkTarget(target: string): void {
	try {
		if (fs.lstatSync(target).isSymbolicLink()) {
			throw new SettingsMutationError(`refusing symlink settings target: ${target}`);
		}
	} catch (err) {
		if (err instanceof SettingsMutationError) throw err;
		// Target does not exist yet — fine.
	}
}

function atomicWriteJson(target: string, value: unknown, options: { defaultMode: number }): void {
	const parent = path.dirname(target);
	fs.mkdirSync(parent, { recursive: true });
	refuseSymlinkTarget(target);

	let mode = options.defaultMode;
	try {
		mode = fs.statSync(target).mode & 0o777;
	} catch {
		// New file: keep default mode.
	}

	const temp = path.join(parent, `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
	let fd: number | undefined;
	try {
		fd = fs.openSync(temp, "wx", mode);
		fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		renameAtomicSync(temp, target);
	} catch (error) {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch { /* best effort */ }
		}
		try {
			fs.unlinkSync(temp);
		} catch { /* best effort */ }
		throw error;
	}
	try {
		fs.fsyncSync(fs.openSync(parent, "r"));
	} catch { /* directory fsync is platform-dependent; best effort */ }
}

function applyPathMutation(layer: GoalSettingsLayer, mutation: SettingsMutation): void {
	if (mutation.path.length === 0) throw new SettingsMutationError("empty settings path");
	// Auditor thinkingLevel accepts the thinking_level alias spelling inside
	// the nested group, mirroring the top-level legacy alias.
	if (mutation.path.length === 2 && mutation.path[0] === "auditor" && (mutation.path[1] === "thinkingLevel" || mutation.path[1] === "thinking_level")) {
		const auditor = (layer.auditor ??= {}) as Record<string, unknown>;
		if (mutation.op === "set") auditor.thinkingLevel = mutation.value;
		else {
			delete auditor.thinkingLevel;
			delete auditor.thinking_level;
		}
		return;
	}
	// SAFETY: `layer` comes from parseSettingsLayer (JSON-object input), so its
	// runtime shape is a plain record keyed by settings names.
	let container: Record<string, unknown> = layer as unknown as Record<string, unknown>;
	for (let i = 0; i < mutation.path.length - 1; i += 1) {
		const key = mutation.path[i]!;
		const next = container[key];
		if (!next || typeof next !== "object") {
			if (mutation.op === "unset") return; // nothing to unset
			container[key] = {};
		}
		container = container[key] as Record<string, unknown>;
	}
	const last = mutation.path[mutation.path.length - 1]!;
	// thinkingLevel/thinking_level are accepted aliases on read; writes operate
	// on BOTH spellings so unset clears hand-edited variants too.
	if (last === "thinkingLevel" || last === "thinking_level") {
		if (mutation.op === "set") container.thinkingLevel = mutation.value;
		else {
			delete container.thinkingLevel;
			delete container.thinking_level;
		}
		return;
	}
	if (mutation.op === "set") container[last] = mutation.value;
	else delete container[last];
}

/** Canonicalize the persisted spelling of aliased keys before writing. */
function canonicalizeAliases(layer: Record<string, unknown>): void {
	if (layer.thinkingLevel !== undefined) {
		layer.thinking_level = layer.thinkingLevel;
		delete layer.thinkingLevel;
	}
	const auditor = layer.auditor;
	if (auditor && typeof auditor === "object" && !Array.isArray(auditor)) {
		const aud = auditor as Record<string, unknown>;
		// Inside the nested group the modern spelling is canonical on disk;
		// parse still accepts the alias so hand-edited files keep working.
		if (aud.thinking_level !== undefined) {
			if (aud.thinkingLevel === undefined) aud.thinkingLevel = aud.thinking_level;
			delete aud.thinking_level;
		}
	}
}

function pruneEmptyObjects(value: unknown): void {
	for (const key of Object.keys(value as Record<string, unknown>)) {
		const child = (value as Record<string, unknown>)[key];
		if (child && typeof child === "object" && !Array.isArray(child)) {
			pruneEmptyObjects(child);
			if (Object.keys(child as Record<string, unknown>).length === 0) delete (value as Record<string, unknown>)[key];
		}
	}
}

/**
 * Apply a scoped mutation under the target's path lock and return a fresh
 * snapshot. Refuses to overwrite an invalid layer; writes atomically;
 * invalidates only the affected cache entry.
 */
export function mutateSettingsLayer(input: MutateSettingsInput): SettingsSnapshot {
	const env = input.env ?? process.env;
	const target = input.scope === "global"
		? goalGlobalSettingsPath(env)
		: input.scope === "local" ? goalLocalSettingsPath(input.cwd) : goalSettingsPath(input.cwd, env);
	const lock = acquirePathLock(`${target}.lock`);

	try {
		const current = readSettingsLayerFresh(target, input.scope);
		if (current.status === "invalid") {
			throw new SettingsMutationError(
				`Refusing to overwrite invalid ${input.scope} settings at ${target}`,
				current.diagnostics,
			);
		}

		const next = structuredClone(current.layer) as Record<string, unknown>;
		// SAFETY: `next` is a clone of a parseSettingsLayer-produced layer, so it
		// satisfies the GoalSettingsLayer structural contract applyPathMutation
		// mutates against.
		applyPathMutation(next as unknown as GoalSettingsLayer, input.mutation);
		pruneEmptyObjects(next);
		canonicalizeAliases(next);

		const reparsed = parseSettingsLayer(JSON.parse(JSON.stringify(next)), input.scope, target);
		if (reparsed.diagnostics.some((d) => d.code === "invalid_value" || d.code === "invalid_nested_key")) {
			throw new SettingsMutationError(`Mutation produced invalid ${input.scope} settings`, reparsed.diagnostics);
		}
		input.validate?.(reparsed.layer, current.layer);

		atomicWriteJson(target, next, { defaultMode: 0o600 });
		invalidateSettingsCachePath(target);
		return loadSettingsSnapshot(input.cwd, env);
	} finally {
		lock.release();
	}
}

// ── legacy whole-file save (routed through the locked mutation path) ────────

/**
 * Save settings to the PROJECT file. Kept for compatibility; internally uses
 * the conflict-safe locked mutation path (replace semantics via unset+set is
 * not needed here: the whole-object replace happens under the same lock with
 * a fresh re-read, so no cached stale object is ever written).
 */
export function saveGoalSettingsFileConfig(cwd: string, settings: GoalSettings): GoalSettings {
	const target = goalSettingsPath(cwd);
	const lock = acquirePathLock(`${target}.lock`);
	try {
		// Fresh re-read under the lock: never persist a cached whole object.
		const current = readSettingsLayerFresh(target, "project");
		if (current.status === "invalid") {
			throw new SettingsMutationError(`Refusing to overwrite invalid project settings at ${target}`, current.diagnostics);
		}
		const clean = buildPersistedLayer(settings);
		atomicWriteJson(target, clean, { defaultMode: 0o600 });
		invalidateSettingsCachePath(target);
		// SAFETY: the persisted layer is the canonical nested settings shape.
		return { ...clean } as unknown as GoalSettings;
	} finally {
		lock.release();
	}
}

/** Canonical persisted form of a resolved/sparse settings object. */
function buildPersistedLayer(settings: GoalSettings): Record<string, unknown> {
	const persisted: Record<string, unknown> = {};
	const auditor = settings.auditor;
	if (auditor) {
		const a: Record<string, unknown> = {};
		// Persistence rules come from the fork-only leaf table: a defaulted leaf is
		// written only when it differs from its default, a text leaf only when
		// truthy, and lists are copied so callers cannot mutate the settings object.
		for (const field of AUDITOR_FIELDS) {
			const value = auditor[field.key];
			if (value === undefined) continue;
			switch (field.persistence) {
				case "defined":
					a[field.key] = Array.isArray(value) ? [...value] : value;
					break;
				case "nonDefault":
					if (value !== field.defaultValue) a[field.key] = value;
					break;
				case "truthy":
					if (value) a[field.key] = value;
					break;
				case "list":
					a[field.key] = [...(value as string[])];
					break;
			}
		}
		if (Object.keys(a).length > 0) persisted.auditor = a;
	}
	if (settings.disableTasks !== undefined) persisted.disableTasks = settings.disableTasks;
	if (settings.disableContracts !== undefined) persisted.disableContracts = settings.disableContracts;
	if (settings.subtaskDepth !== undefined) persisted.subtaskDepth = settings.subtaskDepth;
	if (settings.autoSelectSingleGoal !== undefined) persisted.autoSelectSingleGoal = settings.autoSelectSingleGoal;
	if (settings.auditorProjectResources !== undefined) persisted.auditorProjectResources = settings.auditorProjectResources;
	if (settings.hideUnfocusedBanner !== undefined) persisted.hideUnfocusedBanner = settings.hideUnfocusedBanner;
	if (settings.showAutonomousRuns !== undefined) persisted.showAutonomousRuns = settings.showAutonomousRuns;
	if (settings.showContextUsage !== undefined) persisted.showContextUsage = settings.showContextUsage;
	if (settings.goalsRoot !== undefined) persisted.goalsRoot = settings.goalsRoot;
	if (settings.hideUnfocusedPrompt !== undefined) persisted.hideUnfocusedPrompt = settings.hideUnfocusedPrompt;
	if ((settings as { networkRecovery?: ResolvedGoalNetworkRecoverySettings }).networkRecovery) {
		const nr = (settings as { networkRecovery?: ResolvedGoalNetworkRecoverySettings }).networkRecovery!;
		const o: Record<string, unknown> = {};
		if (nr.maxAttempts !== undefined) o.maxAttempts = nr.maxAttempts;
		if (nr.maxDelayMs !== undefined) o.maxDelayMs = nr.maxDelayMs;
		if (nr.recoverableErrors !== undefined) o.recoverableErrors = [...nr.recoverableErrors];
		if (Object.keys(o).length > 0) persisted.networkRecovery = o;
	}
	if ((settings as { oracle?: ResolvedGoalOracleSettings }).oracle) {
		const o: Record<string, unknown> = {};
		const so = (settings as { oracle?: ResolvedGoalOracleSettings }).oracle!;
		if (so.enabled !== undefined) o.enabled = so.enabled;
		if (so.provider !== undefined) o.provider = so.provider;
		if (so.model !== undefined) o.model = so.model;
		if (so.thinkingLevel !== undefined) o.thinking_level = so.thinkingLevel;
		if (so.projectResources !== undefined) o.projectResources = so.projectResources;
		if (so.maxFailedAttemptsPerBlocker !== undefined) o.maxFailedAttemptsPerBlocker = so.maxFailedAttemptsPerBlocker;
		if (Object.keys(o).length > 0) persisted.oracle = o;
	}
	if (settings.idleContinuationBackoff !== undefined) persisted.idleContinuationBackoff = settings.idleContinuationBackoff;
	if (settings.strictExecutionContract !== undefined) persisted.strictExecutionContract = settings.strictExecutionContract;
	if (settings.maxAutonomousRuns !== undefined) persisted.maxAutonomousRuns = settings.maxAutonomousRuns;
	if (settings.maxIdleTurns !== undefined) persisted.maxIdleTurns = settings.maxIdleTurns;
	if (settings.maxGoalMinutes !== undefined) persisted.maxGoalMinutes = settings.maxGoalMinutes;
	if (settings.stallTimeoutMinutes !== undefined) persisted.stallTimeoutMinutes = settings.stallTimeoutMinutes;
	if (settings.objectiveMaxChars !== undefined) persisted.objectiveMaxChars = settings.objectiveMaxChars;
	if (settings.keybindings) persisted.keybindings = structuredClone(settings.keybindings);
	if (settings.commands) persisted.commands = structuredClone(settings.commands);
	if (settings.pauseOrder) persisted.pauseOrder = settings.pauseOrder;
	return persisted;
}

// ── reporting ───────────────────────────────────────────────────────────────

/**
 * E2: which env var (if any) overrides a settings key's effective value.
 */
export function envOverrideFor(key: keyof GoalSettings | "settingsFile", env: NodeJS.ProcessEnv = process.env): string | null {
	if (key === "goalsRoot" && env.PI_GOAL_ROOT !== undefined) return "PI_GOAL_ROOT";
	if (key === "disableTasks" && env.PI_GOAL_DISABLE_TASKS !== undefined) return "PI_GOAL_DISABLE_TASKS";
	if (key === "disableContracts" && env.PI_GOAL_DISABLE_CONTRACTS !== undefined) return "PI_GOAL_DISABLE_CONTRACTS";
	if (key === "objectiveMaxChars" && env.PI_GOAL_OBJECTIVE_MAX_CHARS !== undefined) return "PI_GOAL_OBJECTIVE_MAX_CHARS";
	if (key === "networkRecovery") {
		if (env.PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS !== undefined) return "PI_GOAL_NETWORK_RECOVERY_MAX_ATTEMPTS";
		if (env.PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS !== undefined) return "PI_GOAL_NETWORK_RECOVERY_MAX_DELAY_MS";
	}
	if (key === "settingsFile" && env[PI_GOAL_SETTINGS_FILE_ENV] !== undefined) return PI_GOAL_SETTINGS_FILE_ENV;
	return null;
}

function textPresence(value: string | undefined): string {
	return value ? `(set, ${value.length} chars)` : "(unset)";
}

function listPresence(value: string[] | undefined): string {
	return value ? `${value.length} item(s)` : "(unset)";
}

/**
 * E2: effective-settings report with per-leaf provenance
 * (environment > project > global > default), surfaced by /goal-status.
 */
export function effectiveSettingsReport(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const snapshot = loadSettingsSnapshot(cwd, env);
	const lines = ["Settings (provenance):"];
	const rows: Array<{ key: string; label: string; format: () => string }> = [
		{ key: "autoSelectSingleGoal", label: "autoSelectSingleGoal", format: () => String(snapshot.value.autoSelectSingleGoal) },
		{ key: "disableContracts", label: "disableContracts", format: () => String(snapshot.value.disableContracts) },
		{ key: "disableTasks", label: "disableTasks", format: () => String(snapshot.value.disableTasks) },
		{ key: "subtaskDepth", label: "subtaskDepth", format: () => String(snapshot.value.subtaskDepth) },
		// Auditor rows come from the fork-only leaf table: one row per leaf, in the
		// order the table declares (labels and fallbacks live there).
		...AUDITOR_FIELDS.map((field) => {
			const value = snapshot.value.auditor?.[field.key];
			const render = (): string => {
				switch (field.statusFormat) {
					case "boolean":
						return String(value ?? false);
					case "defaultText":
						return value === undefined
							? (field.statusFallback ?? "(unset)")
							: String(value);
					case "textPresence":
						return textPresence(value as string | undefined);
					case "listPresence":
						return listPresence(value as string[] | undefined);
					case "string":
						return String(value);
				}
			};
			return {
				key: `auditor.${field.key as string}`,
				label: field.statusLabel,
				format: render,
			};
		}),
		{ key: "hideUnfocusedBanner", label: "hide unfocused banner", format: () => String(snapshot.value.hideUnfocusedBanner) },
		{ key: "showAutonomousRuns", label: "show autonomous runs line", format: () => String(snapshot.value.showAutonomousRuns) },
		{ key: "showContextUsage", label: "show context usage line", format: () => String(snapshot.value.showContextUsage) },
		{ key: "goalsRoot", label: "goals root (reload to change)", format: () => snapshot.value.goalsRoot ?? ".pi/goals" },
		{ key: "idleContinuationBackoff", label: "slow repeated idle replies (opt-in)", format: () => String(snapshot.value.idleContinuationBackoff) },
		{ key: "strictExecutionContract", label: "explicit execution contracts (opt-in)", format: () => String(snapshot.value.strictExecutionContract) },
		{ key: "maxAutonomousRuns", label: "autonomous run allowance", format: () => snapshot.value.maxAutonomousRuns === 0 ? "0 (disabled)" : String(snapshot.value.maxAutonomousRuns ?? "unlimited (default)") },
		{ key: "stallTimeoutMinutes", label: "stall timeout (minutes)", format: () => String(snapshot.value.stallTimeoutMinutes) },
		{ key: "objectiveMaxChars", label: "max objective length (0 = none)", format: () => String(snapshot.value.objectiveMaxChars) },
		{ key: "networkRecovery.maxAttempts", label: "network recovery attempts (0 = unbounded)", format: () => String(snapshot.value.networkRecovery?.maxAttempts ?? 0) },
		{ key: "networkRecovery.maxDelayMs", label: "network recovery max delay (ms)", format: () => String(snapshot.value.networkRecovery?.maxDelayMs ?? DEFAULT_NETWORK_RECOVERY_MAX_DELAY_MS) },
		{ key: "networkRecovery.recoverableErrors", label: "recoverable provider errors", format: () => snapshot.value.networkRecovery?.recoverableErrors?.length ? snapshot.value.networkRecovery.recoverableErrors.join(", ") : "(none)" },
		{ key: "pauseOrder", label: "pause order", format: () => snapshot.value.pauseOrder ?? "together" },
		{ key: "keybindings", label: "dashboard keybindings", format: () => `${snapshot.value.keybindings!.dashboard.toggleExpand}, ${snapshot.value.keybindings!.dashboard.scrollUp}, ${snapshot.value.keybindings!.dashboard.scrollDown}` },
	];
	for (const row of rows) {
		const resolved = snapshot.provenance.get(row.key);
		let source: string;
		if (resolved?.source === "environment") source = `env (${resolved.envVar})`;
		else source = resolved?.source ?? "default";
		const combined = additiveSetting(row.key, [snapshot.global.layer, snapshot.project.layer, snapshot.local.layer]);
		if (combined) source = combined.contributors.map(i => ["global", "project", "local"][i]).join(" + ") || "no contributors";
		lines.push(`  ${row.label}: ${row.format()} (${source})`);
	}
	if (snapshot.value.auditorProjectResources === true) {
		lines.push(`  NOTE: ${AUDITOR_PROJECT_RESOURCES_MIGRATION_NOTICE}`);
	}
	for (const [id] of GOAL_COMMANDS) {
		const source = snapshot.provenance.get(`commands.${id}`)?.source ?? "default";
		lines.push(`  ${id}: ${(snapshot.value.commands?.[id] ?? [id]).map(route => `/${route}`).join(", ") || "disabled"} (${source})`);
	}
	for (const action of GOAL_KEY_ACTIONS) {
		const source = snapshot.provenance.get(action.path.join("."));
		lines.push(`  ${action.label}: ${formatGoalKeybinding(source?.value as GoalKeybinding)} (${source?.source ?? "default"})`);
	}
	lines.push(`  local settings file: ${snapshot.local.path}`);
	lines.push(`  project settings file: ${snapshot.project.path}`);
	lines.push(`  global settings file: ${snapshot.global.path}`);
	const fileOverride = envOverrideFor("settingsFile", env);
	if (fileOverride) lines.push(`  (settings file overridden by ${fileOverride})`);
	return lines;
}

export function isAuditorEnabledByDefault(settings: GoalSettings): boolean {
	// Auditor participates unless explicitly disabled at any layer.
	return settings.auditor?.disabled !== true;
}

/**
 * Fork-only tests for the configurable provider-error recovery classification
 * (openspec change configure-goal-provider-error-recovery).
 *
 * Covers the spec's six requirements: the default-off contract, literal and
 * case-insensitive matching, the built-in quota/billing precedence, degradation
 * when the settings read fails, and the real `agent_end` → `agent_settled`
 * lifecycle for a configured and an unconfigured 498.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import piGoalExtension from "./support/eager-goal-extension.ts";
import { createGoal, goalFocusDetails, type GoalRecord, type GoalStateEntry } from "../extensions/goal-record.ts";
import { goalSettingsPath, invalidateGoalSettingsCache, loadGoalSettings, parseSettingsLayer, saveGoalSettingsFileConfig } from "../extensions/goal-settings.ts";
import { hasRecoverableProviderError } from "../extensions/fork-provider-error-recovery.ts";

/** The exact reported failure, as Pi surfaces it in errorMessage. */
const REPORTED_498 = "axonhub API error (498): 498 Client Closed Request";
const REPORTED_503 = '503: {"type":"server_error","message":"Error from provider: Endpoint is unavailable."}';

const ERROR_498_MESSAGE = { role: "assistant", stopReason: "error", errorMessage: REPORTED_498 };

/** No-op reader: keeps classification tests free of settings I/O. */
const noPatterns = () => [] as string[];
const patterns = (...items: string[]) => () => items;

// ── Harness (mirrors tests/goal-network-recovery.test.ts) ───────────────────

interface HandlerMap {
	[key: string]: (event: any, ctx: ExtensionContext) => Promise<unknown> | unknown;
}

function createHarness(cwd: string) {
	const handlers: HandlerMap = {};
	const sentMessages: Array<{ customType?: string; details?: unknown }> = [];
	const notifications: Array<{ message: string; level?: string }> = [];

	const mockPi = {
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: (...args: never[]) => unknown) => {
			handlers[event] = handler as HandlerMap[string];
		},
		appendEntry: () => {},
		registerMessageRenderer: () => {},
		sendMessage: (msg: { customType?: string; details?: unknown }) => {
			sentMessages.push(msg);
		},
		sendUserMessage: () => {},
		getActiveTools: () => ["read", "bash", "edit", "write"],
		setActiveTools: () => {},
		hasUI: false,
	};

	const ctx = {
		cwd,
		hasUI: false,
		sessionManager: {
			getBranch: () => [],
			getCwd: () => cwd,
			getSessionId: () => "test-session",
			getRoot: () => cwd,
			append: () => {},
			appendModelChange: () => {},
			appendThinkingLevelChange: () => {},
			appendCompetingWriteCheck: () => {},
			buildSessionContext: () => ({ messages: [], sessionId: "test", model: null, thinkingLevel: "medium" }),
		},
		getSystemPrompt: () => "",
		isIdle: () => false,
		hasPendingMessages: () => true,
		abort: () => {},
		ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
	} as unknown as ExtensionContext;

	piGoalExtension(mockPi as never);

	return { core: (mockPi as unknown as { _goalCore: any })._goalCore, handlers, sentMessages, notifications, ctx };
}

function fixtureCwd(): { cwd: string; goal: GoalRecord } {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-"));
	mkdirSync(path.join(cwd, ".pi", "goals", "archived"), { recursive: true });
	writeFileSync(path.join(cwd, ".pi", "goals", "active_goal_fixture.md"), readFileSync(new URL("./fixtures/goals/active_goal_fixture.md", import.meta.url), "utf8"));
	const parsed = createGoal(
		{ objective: "Golden fixture goal objective", autoContinue: true, sisyphus: false },
		Date.UTC(2026, 7, 3, 9, 0, 0),
	);
	return { cwd, goal: { ...parsed, id: "golden_fixture_goal" } };
}

function sessionEntriesFor(goal: GoalRecord) {
	const stateEntry: GoalStateEntry = {
		version: 3,
		goal: {
			...goal,
			activePath: ".pi/goals/active_goal_fixture.md",
			usage: { tokensUsed: 0, activeSeconds: 0 },
			taskList: undefined,
			verificationContract: undefined,
		},
	};
	return [
		{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(goal.id, "created") },
		{ type: "custom", customType: "pi-goal-state", data: stateEntry },
	];
}

async function startSession(handlers: HandlerMap, ctx: ExtensionContext, entries: unknown[]) {
	const ss = handlers["session_start"];
	assert.ok(ss, "session_start handler must be registered");
	await ss({ reason: "start" }, {
		...ctx,
		sessionManager: { ...ctx.sessionManager, getBranch: () => entries },
	} as unknown as ExtensionContext);
}

/** Idle ctx: continuation fires immediately instead of rescheduling. */
function idleCtx(ctx: ExtensionContext): ExtensionContext {
	return { ...ctx, isIdle: () => true, hasPendingMessages: () => false } as unknown as ExtensionContext;
}

async function countCheckpoints(h: ReturnType<typeof createHarness>): Promise<number> {
	await new Promise((resolve) => setTimeout(resolve, 20));
	return h.sentMessages.filter(
		(m) => m.customType === "pi-goal-event" && (m.details as { kind?: string } | undefined)?.kind === "checkpoint",
	).length;
}

/** Isolate the global settings layer so ambient user config cannot decide a test. */
async function withIsolatedGlobalSettings<T>(fn: () => Promise<T>): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-global-"));
	const previous = process.env.PI_GOAL_GLOBAL_SETTINGS_FILE;
	process.env.PI_GOAL_GLOBAL_SETTINGS_FILE = path.join(dir, "global.json");
	invalidateGoalSettingsCache();
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.PI_GOAL_GLOBAL_SETTINGS_FILE;
		else process.env.PI_GOAL_GLOBAL_SETTINGS_FILE = previous;
		invalidateGoalSettingsCache();
		rmSync(dir, { recursive: true, force: true });
	}
}

// ── Classification ─────────────────────────────────────────────────────────

test("classification: gateway 499 is transient even without a configured pattern", () => {
	assert.equal(hasRecoverableProviderError(process.cwd(), [{ ...ERROR_498_MESSAGE, errorMessage: "HTTP 499" }], noPatterns), true);
});

test("classification: default empty list keeps the 498 on the non-transient dead end", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], noPatterns), false);
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], patterns("498")), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("classification: configured text matches case-insensitively", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], patterns("CLIENT CLOSED REQUEST")), true);
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], patterns("client closed request")), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("classification: entries are literal substrings, not regular expressions", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], patterns("4.8")), false, "'.' must not act as a wildcard");
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], patterns("49+")), false, "'+' must stay literal");
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], patterns("498")), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("classification: non-error messages never match a configured pattern", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		assert.equal(hasRecoverableProviderError(cwd, [{ role: "assistant", stopReason: "toolUse", errorMessage: REPORTED_498 }], patterns("498")), false);
		assert.equal(hasRecoverableProviderError(cwd, [{ role: "assistant", stopReason: "aborted", errorMessage: REPORTED_498 }], patterns("498")), false);
		assert.equal(hasRecoverableProviderError(cwd, [{ role: "user", content: REPORTED_498 }], patterns("498")), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("classification: the built-in quota/billing denial wins over a configured pattern", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		const quotaMessage = {
			role: "assistant",
			stopReason: "error",
			errorMessage: `429: insufficient_quota — ${REPORTED_498}`,
		};
		assert.equal(hasRecoverableProviderError(cwd, [quotaMessage], patterns("498")), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("classification: built-in transient errors still classify with an empty configured list", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		assert.equal(hasRecoverableProviderError(cwd, [{ role: "assistant", stopReason: "error", errorMessage: REPORTED_503 }], noPatterns), true);
		assert.equal(hasRecoverableProviderError(cwd, [{ role: "assistant", stopReason: "error", errorMessage: REPORTED_498 }], noPatterns), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("classification: a settings read failure degrades to the built-in classifier", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		const exploding = () => {
			throw new Error("settings unavailable");
		};
		assert.doesNotThrow(() => hasRecoverableProviderError(cwd, [{ role: "assistant", stopReason: "error", errorMessage: REPORTED_503 }], exploding));
		assert.equal(hasRecoverableProviderError(cwd, [{ role: "assistant", stopReason: "error", errorMessage: REPORTED_503 }], exploding), true, "built-in transient classification survives");
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE], exploding), false, "no configured pattern is applied");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("classification: the layered settings file supplies the configured patterns", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		saveGoalSettingsFileConfig(cwd, { networkRecovery: { maxAttempts: 0, maxDelayMs: 80_000, recoverableErrors: ["498", "client closed request"] } });
		assert.ok(readFileSync(goalSettingsPath(cwd), "utf8").includes("recoverableErrors"), "the leaf round-trips through the project file");
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE]), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

// ── Invalid configuration diagnostics (spec requirement 5) ────────────────

/** Every invalid shape must diagnose at the leaf path and drop the list as a whole. */
const INVALID_LEAVES: Array<[string, unknown]> = [
	["not an array", "498"],
	["empty string entry", ["", "498"]],
	["single-character entry", ["9"]],
	["entry above 120 characters", ["x".repeat(121)]],
	["more than 20 entries", Array.from({ length: 21 }, (_, index) => `err${index}`)],
];

test("diagnostics: every invalid recoverableErrors shape reports invalid_value and drops the leaf", () => {
	for (const [label, value] of INVALID_LEAVES) {
		const { layer, diagnostics } = parseSettingsLayer({ networkRecovery: { recoverableErrors: value } }, "project", "(inline)");
		assert.deepEqual(
			diagnostics.map((d) => [d.code, d.settingPath]),
			[["invalid_value", "networkRecovery.recoverableErrors"]],
			`${label} must produce exactly one invalid_value diagnostic at the leaf path`,
		);
		assert.equal(layer.networkRecovery, undefined, `${label} must drop the whole leaf`);
	}
});

test("diagnostics: valid and explicitly empty lists are accepted without diagnostics", () => {
	const valid = parseSettingsLayer({ networkRecovery: { recoverableErrors: ["498", "client closed request"] } }, "project", "(inline)");
	assert.deepEqual(valid.diagnostics, []);
	assert.deepEqual(valid.layer.networkRecovery, { recoverableErrors: ["498", "client closed request"] });

	const empty = parseSettingsLayer({ networkRecovery: { recoverableErrors: [] } }, "project", "(inline)");
	assert.deepEqual(empty.diagnostics, []);
	assert.deepEqual(empty.layer.networkRecovery, { recoverableErrors: [] }, "an explicit [] stays configured (built-ins only)");
});

test("diagnostics: an invalid leaf in the settings file falls back to the empty default in the live classifier", () => withIsolatedGlobalSettings(async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-fork-provider-error-cwd-"));
	try {
		mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		writeFileSync(goalSettingsPath(cwd), JSON.stringify({ networkRecovery: { recoverableErrors: "498" } }), "utf8");
		invalidateGoalSettingsCache();
		assert.deepEqual(loadGoalSettings(cwd).networkRecovery?.recoverableErrors, [], "the dropped leaf resolves to the empty default");
		assert.equal(hasRecoverableProviderError(cwd, [ERROR_498_MESSAGE]), false, "an invalid list must not make 498 recoverable");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}));

// ── agent_end → agent_settled lifecycle ────────────────────────────────────

test("lifecycle: a configured 498 schedules goal-level recovery after settle", async () => {
	await withIsolatedGlobalSettings(async () => {
		const { cwd, goal } = fixtureCwd();
		saveGoalSettingsFileConfig(cwd, { maxAutonomousRuns: 100, networkRecovery: { maxAttempts: 0, maxDelayMs: 80_000, recoverableErrors: ["498"] } });
		const h = createHarness(cwd);
		await startSession(h.handlers, h.ctx, sessionEntriesFor(goal));
		await h.handlers["before_agent_start"]!({ systemPrompt: "base", prompt: "user typed: continue", systemPromptOptions: {} }, h.ctx);

		await h.handlers["agent_end"]!({ messages: [ERROR_498_MESSAGE] }, idleCtx(h.ctx));
		assert.equal(await countCheckpoints(h), 0, "agent_end must not race Pi's built-in retries");

		await h.handlers["agent_settled"]!({}, idleCtx(h.ctx));
		assert.match(h.notifications.at(-1)?.message ?? "", /Retrying the goal in 5s/, "the configured 498 must engage the existing recovery ladder");
		assert.equal(await countCheckpoints(h), 0, "the first recovery is delayed by the backoff policy");
		assert.equal(h.core.state.goal?.status, "active", "recovery keeps the goal active");
	});
});

test("lifecycle: an unconfigured 498 pauses with the provider error after settle", async () => {
	await withIsolatedGlobalSettings(async () => {
		const { cwd, goal } = fixtureCwd();
		saveGoalSettingsFileConfig(cwd, { maxAutonomousRuns: 100 });
		const h = createHarness(cwd);
		await startSession(h.handlers, h.ctx, sessionEntriesFor(goal));
		await h.handlers["before_agent_start"]!({ systemPrompt: "base", prompt: "user typed: continue", systemPromptOptions: {} }, h.ctx);

		await h.handlers["agent_end"]!({ messages: [ERROR_498_MESSAGE] }, idleCtx(h.ctx));
		await h.handlers["agent_settled"]!({}, idleCtx(h.ctx));

		assert.equal(h.notifications.some((n) => /Retrying the goal/.test(n.message)), false, "no recovery may be scheduled by default");
		assert.equal(await countCheckpoints(h), 0, "no continuation is queued for an unclassified provider error");
		assert.equal(h.core.state.goal?.status, "paused");
		assert.match(h.core.state.goal?.pauseReason ?? "", /provider returned an error/i);
	});
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import goalExtension from "../extensions/goal.ts";
import { createGoal, goalFocusDetails } from "../extensions/goal-record.ts";
import { appendGoalEvent } from "../extensions/goal-ledger.ts";
const LIVE_CONTEXT_TYPE = "pi-goal-live-context";
import { writeActiveGoalFile } from "../extensions/storage/goal-files.ts";

interface SentMessage {
	customType: string;
	content: string;
	display: boolean | undefined;
	details: Record<string, unknown> | undefined;
}

async function createHarness(cwd: string, sessionEntries: unknown[]) {
	const handlers = new Map<string, Function>();
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const sent: SentMessage[] = [];
	let activeTools = ["read", "bash", "edit", "write"];
	const pi = {
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: (name: string, def: any) => { commands.set(name, def); },
		on: (event: string, handler: Function) => { handlers.set(event, handler); },
		appendEntry: () => {},
		registerMessageRenderer: () => {},
		sendMessage: (message: SentMessage) => {
			sent.push({ customType: message.customType, content: String(message.content ?? ""), display: message.display, details: message.details });
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => { activeTools = [...names]; },
		hasUI: false,
	};
	const ctx = {
		cwd,
		hasUI: false,
		sessionManager: {
			getBranch: () => sessionEntries,
			getCwd: () => cwd,
			getSessionId: () => "context-message-test-session",
			getRoot: () => cwd,
		},
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			onTerminalInput: () => () => {},
			select: async () => undefined,
			confirm: async () => false,
			custom: async () => undefined,
		},
		getSystemPrompt: () => "base prompt",
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort: () => {},
	} as unknown as ExtensionContext;
	await goalExtension(pi as any, {});
	const contextMessages = () => sent.filter((m) => m.customType === "pi-goal-context-event" || m.customType === "pi-goal-state-event");
	return { handlers, commands, tools, ctx, sent, contextMessages };
}

function fixture(settings: Record<string, unknown> = { autoSelectSingleGoal: false, disabled: true }) {
	const cwd = mkdtempSync(path.join(tmpdir(), "goal-context-msg-"));
	mkdirSync(path.join(cwd, ".pi", "goals", "archived"), { recursive: true });
	writeFileSync(path.join(cwd, ".pi", "pi-goal-x-settings.json"), JSON.stringify(settings));
	const goal = createGoal({
		objective: "=== Goal ===\nObjective: Context message goal",
		autoContinue: true,
		sisyphus: false,
	}, Date.UTC(2026, 8, 6, 9, 0, 0));
	const written = writeActiveGoalFile({ cwd }, goal);
	const cleanup = () => { try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best-effort; failure must not fail the test */ } };
	return { cwd, goal: written, cleanup };
}

test("goal creation does not persist a context or state snapshot", async () => {
	const f = fixture();
	try {
		const { commands, ctx, contextMessages, sent } = await createHarness(f.cwd, []);
		// /goal-direct is a direct creation path (replaceGoal).
		await commands.get("goal-direct").handler("Brand new goal", ctx);
		assert.deepEqual(contextMessages(), []);
		// Append-only plumbing: nothing else was sent apart from UI-free messages.
		assert.ok(sent.every((m) => m.customType !== "pi-goal-event"), "creation must not send a checkpoint marker");
	} finally {
		f.cleanup();
	}
});

test("session load writes no snapshots when the branch has no copy after the last compaction", async () => {
	const f = fixture();
	try {
		const sessionEntries = [
			{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(f.goal.id, "created") },
			{ type: "compaction", id: "c1", summary: "older context summarized" },
		];
		const { handlers, ctx, contextMessages } = await createHarness(f.cwd, sessionEntries);
		await handlers.get("session_start")!({ reason: "resume" }, ctx);
		assert.deepEqual(contextMessages(), []);
	} finally {
		f.cleanup();
	}
});

test("session load does NOT re-send when a context message already exists after the last compaction", async () => {
	const f = fixture();
	try {
		const sessionEntries = [
			{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(f.goal.id, "created") },
			{ type: "compaction", id: "c1", summary: "older context summarized" },
			{ type: "custom_message", customType: "pi-goal-context-event", content: "[PI GOAL CONTEXT goalId=existing]" },
		];
		const { handlers, ctx, contextMessages } = await createHarness(f.cwd, sessionEntries);
		await handlers.get("session_start")!({ reason: "resume" }, ctx);
		assert.equal(contextMessages().length, 0, "existing copy suppresses the re-send");
	} finally {
		f.cleanup();
	}
});

test("session load without any compaction leaves legacy sessions untouched", async () => {
	const f = fixture();
	try {
		// Fresh-looking branch with a focus entry but no context message yet
		// (legacy session upgrading to the message channel).
		const sessionEntries = [
			{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(f.goal.id, "created") },
		];
		const { handlers, ctx, contextMessages } = await createHarness(f.cwd, sessionEntries);
		await handlers.get("session_start")!({ reason: "resume" }, ctx);
		assert.deepEqual(contextMessages(), []);
	} finally {
		f.cleanup();
	}
});

test("session_compact writes no snapshot and the next model request resumes without telemetry", async () => {
	const f = fixture();
	try {
		f.goal.tokenBudget = 100;
		f.goal.usage = { activeSeconds: 60, tokensUsed: 25 };
		f.goal.verificationContract = "Run the package tests.";
		f.goal.currentTaskId = "t1";
		f.goal.taskList = { tasks: [{ id: "t1", title: "Finish verification", status: "pending", verificationContract: "All tests pass." }], blockCompletion: true, proposedAt: "2026-10-07T00:00:00.000Z" };
		writeActiveGoalFile({ cwd: f.cwd }, f.goal);
		const sessionEntries = [
			{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(f.goal.id, "created") },
		];
		const { handlers, ctx, contextMessages } = await createHarness(f.cwd, sessionEntries);
		appendGoalEvent(ctx, { type: "audit_usage", goalId: f.goal.id, tokens: 77, inputTokens: 33, outputTokens: 44, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1234, turns: 1, at: "2026-10-07T00:00:01.000Z" });
		appendGoalEvent(ctx, { type: "completion_requested", goalId: f.goal.id, summary: "verify", at: "2026-10-07T00:00:02.000Z" });
		appendGoalEvent(ctx, { type: "audit_result", goalId: f.goal.id, verdict: "disapproved", report: "The verification evidence is missing.", at: "2026-10-07T00:00:03.000Z" });
		await handlers.get("session_start")!({ reason: "start" }, ctx);
		await handlers.get("session_compact")!({}, ctx);
		assert.deepEqual(contextMessages(), []);
		const result = await handlers.get("context_with_system")?.({ messages: [
			{ role: "system", content: "base prompt" },
			{ role: "user", content: "compacted summary", timestamp: 1 },
		] }, ctx);
		const messages = (result as { messages?: Array<{ role?: string; customType?: string; content?: string }> } | undefined)?.messages ?? [];
		const liveContext = messages.find(message => message.role === "custom" && message.customType === LIVE_CONTEXT_TYPE && message.content?.startsWith(`[PI GOAL ACTIVE goalId=${f.goal.id}]`));
		assert.ok(liveContext, "active policy is re-injected after compaction");
		const liveText = messages.filter(m => m.customType === LIVE_CONTEXT_TYPE).map(m => m.content).join("\n");
		assert.match(liveText, /Finish verification/);
		assert.match(liveText, /All tests pass/);
		assert.match(liveText, /The verification evidence is missing/);
		assert.match(liveText, /Lifetime token budget cap: 100 tokens/);
		assert.doesNotMatch(liveText, /audit_usage|Audit cost:|Time spent:|Tokens used: 25|Context snapshot:|Goal snapshot:/);
	} finally {
		f.cleanup();
	}
});

test("get_goal keeps compact results separate from explicit verbose and paginated reads", async () => {
	const f = fixture();
	try {
		f.goal.objective = "Long objective: " + "x".repeat(300) + " final requirement";
		writeActiveGoalFile({ cwd: f.cwd }, f.goal);
		const { handlers, tools, ctx } = await createHarness(f.cwd, [
			{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(f.goal.id, "created") },
		]);
		await handlers.get("session_start")!({ reason: "resume" }, ctx);
		const read = (args: object) => tools.get("get_goal").execute("read", args, undefined, undefined, ctx);
		const normal = await read({});
		assert.equal(normal.details.goal.objective, f.goal.objective.slice(0, 200) + "…");
		assert.equal((await read({ verbose: true })).details.goal.objective, f.goal.objective);
		assert.match((await read({ section: "objective" })).content[0].text, /final requirement/);
	} finally {
		f.cleanup();
	}
});

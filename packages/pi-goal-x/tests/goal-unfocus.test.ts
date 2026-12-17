import goalExtension from "./support/eager-goal-extension.ts";

import { goalStorageContext } from "../extensions/storage/goal-root.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGoal, goalFocusDetails, type GoalRecord } from "../extensions/goal-record.ts";
import { writeActiveGoalFile } from "../extensions/storage/goal-files.ts";
import { invalidateGoalSettingsCache } from "../extensions/settings/files.ts";
import { tempDir } from "./support/fs.ts";

interface HarnessOptions {
	cwd: string;
	sessionEntries: unknown[];
	hasUI?: boolean;
	mode?: "tui" | "rpc";
	idle?: boolean;
	custom?: () => Promise<unknown>;
	runCompletionAuditor?: (...args: any[]) => Promise<any>;
}

function createHarness(options: HarnessOptions) {
	const appendedEntries: Array<{ customType: string; data: unknown }> = [];
	const notifications: string[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
	const handlers = new Map<string, Function>();
	const tools = new Map<string, any>();
	const sentMessages: Array<{ customType: string; content: string; details: any }> = [];
	let activeTools = ["read", "bash", "edit", "write"];
	let abortCount = 0;
	let selectCount = 0, confirmCount = 0;

	const pi = {
		registerTool: (definition: any) => { tools.set(definition.name, definition); },
		registerCommand: (name: string, definition: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => {
			commands.set(name, definition);
		},
		on: (event: string, handler: Function) => { handlers.set(event, handler); },
		appendEntry: (customType: string, data: unknown) => { appendedEntries.push({ customType, data }); },
		registerMessageRenderer: () => {},
		sendMessage: (message: { customType: string; content: string; details: any }) => {
			sentMessages.push({ customType: message.customType, content: String(message.content ?? ""), details: message.details });
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => { activeTools = [...names]; },
		hasUI: options.hasUI ?? false,
	};

	const ctx = {
		cwd: options.cwd,
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? false,
		sessionManager: {
			getBranch: () => options.sessionEntries,
			getCwd: () => options.cwd,
			getSessionId: () => "unfocus-test-session",
			getRoot: () => options.cwd,
		},
		ui: {
			notify: (message: string) => { notifications.push(message); },
			setStatus: () => {},
			setWidget: () => {},
			onTerminalInput: () => () => {},
			select: async () => { selectCount += 1; return undefined; },
			confirm: async () => { confirmCount++; return false; },
			custom: async () => options.custom ? options.custom() : undefined,
		},
		getSystemPrompt: () => "base prompt",
		isIdle: () => options.idle ?? true,
		hasPendingMessages: () => false,
		abort: () => { abortCount += 1; },
	} as unknown as ExtensionContext;

	goalExtension(pi as any, { runCompletionAuditor: options.runCompletionAuditor });
	return {
		ctx,
		commands,
		handlers,
		tools,
		appendedEntries,
		notifications,
		sentMessages,
		steeringContents: () => sentMessages.filter((m) => m.customType === "pi-goal-steering-event").map((m) => m.content),
		emit: async (name: string, event: unknown) => handlers.get(name)?.(event, ctx),
		get confirmCount() { return confirmCount; },
		get abortCount() { return abortCount; },
		get selectCount() { return selectCount; },
	};
}

function createFixture(overrides: Partial<GoalRecord> = {}, settings: Record<string, unknown> = { autoSelectSingleGoal: false, disabled: true }) {
	const cwd = tempDir("goal-unfocus-");
	mkdirSync(path.join(cwd, ".pi", "goals", "archived"), { recursive: true });
	writeFileSync(path.join(cwd, ".pi", "pi-goal-x-settings.json"), JSON.stringify(settings));
	const goal = createGoal({ objective: "Keep this shared goal open", autoContinue: true, sisyphus: false });
	Object.assign(goal, overrides);
	const written = writeActiveGoalFile({ cwd } as ExtensionContext, goal);
	return {
		cwd,
		goal: written,
		activePath: path.join(cwd, written.activePath!),
		cleanup: () => rmSync(cwd, { recursive: true, force: true }),
	};
}

function latestFocusEntry(entries: Array<{ customType: string; data: unknown }>) {
	return [...entries].reverse().find((entry) => entry.customType === "pi-goal-focus");
}

test("/goal-unfocus is idempotent, session-local, and leaves the active goal byte-for-byte unchanged", async () => {
	const fixture = createFixture();
	const originalGoalFile = readFileSync(fixture.activePath);
	const harness = createHarness({
		cwd: fixture.cwd,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "created") }],
	});

	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		const command = harness.commands.get("goal-unfocus");
		assert.ok(command, "/goal-unfocus must be registered");
		await command.handler("", harness.ctx);

		assert.deepEqual(latestFocusEntry(harness.appendedEntries)?.data, {
			version: 1,
			focusedGoalId: null,
			reason: "unfocused",
		});
		assert.equal(existsSync(fixture.activePath), true);
		assert.deepEqual(readFileSync(fixture.activePath), originalGoalFile);
		assert.equal(existsSync(path.join(fixture.cwd, ".pi", "goals", "goal_events.jsonl")), false, "unfocus must not write the shared ledger");
		assert.equal(readdirSync(path.join(fixture.cwd, ".pi", "goals", "archived")).length, 0);
		assert.match(harness.notifications.at(-1) ?? "", /remains open in \.pi\/goals/);

		const focusEntryCount = harness.appendedEntries.filter((entry) => entry.customType === "pi-goal-focus").length;
		await command.handler("", harness.ctx);
		const repeatedFocusEntries = harness.appendedEntries.filter((entry) => entry.customType === "pi-goal-focus");
		assert.equal(repeatedFocusEntries.length, focusEntryCount + 1);
		assert.deepEqual(repeatedFocusEntries.at(-1)?.data, {
			version: 1,
			focusedGoalId: null,
			reason: "unfocused",
		});
		assert.deepEqual(readFileSync(fixture.activePath), originalGoalFile);

		await harness.handlers.get("before_agent_start")?.(
			{ systemPrompt: "base prompt", prompt: "ordinary user request" }, harness.ctx);
		const promptResult = await harness.handlers.get("context_with_system")?.({ messages: [] }, harness.ctx);
		assert.equal(hasUnfocusedReminder(promptResult), false, "unfocus must not add a model-facing reminder");
		assert.deepEqual(harness.steeringContents(), [], "unfocus must not add a hidden steering message");
		assert.doesNotMatch(promptResult?.messages?.at(-1)?.content ?? "", /\[PI GOAL ACTIVE/);
	} finally {
		fixture.cleanup();
	}
});

function hasUnfocusedReminder(result: unknown): boolean {
	return JSON.stringify(result ?? null).includes("PI GOAL UNFOCUSED");
}

test("hideUnfocusedPrompt no longer changes the model-facing reminder (#72 retired)", async () => {
	const fixture = createFixture({}, { autoSelectSingleGoal: false, disabled: true, hideUnfocusedPrompt: true });
	const harness = createHarness({ cwd: fixture.cwd, sessionEntries: [] });
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "hello" }, harness.ctx);
		const result = await harness.handlers.get("context_with_system")?.({ messages: [] }, harness.ctx);
		assert.equal(hasUnfocusedReminder(result), false, "the retired setting never re-enables the reminder");
		assert.deepEqual(harness.steeringContents(), [], "no hidden steering message may be appended");
	} finally {
		fixture.cleanup();
	}
});

test("hideUnfocusedBanner never changes model input", async () => {
	const fixture = createFixture({}, { autoSelectSingleGoal: false, disabled: true, hideUnfocusedBanner: true });
	const harness = createHarness({ cwd: fixture.cwd, sessionEntries: [] });
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "hello" }, harness.ctx);
		const result = await harness.handlers.get("context_with_system")?.({ messages: [] }, harness.ctx);
		assert.equal(hasUnfocusedReminder(result), false, "the banner setting must not reach the prompt path");
	} finally {
		fixture.cleanup();
	}
});

test("the retired reminder setting never suppresses stale-checkpoint rejection", async () => {
	const fixture = createFixture({}, { autoSelectSingleGoal: false, disabled: true, hideUnfocusedPrompt: true });
	const harness = createHarness({ cwd: fixture.cwd, sessionEntries: [] });
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.handlers.get("before_agent_start")?.(
			{ systemPrompt: "base", prompt: '<pi_goal_continuation goal_id="ghost-goal" kind="checkpoint">continue' },
			harness.ctx,
		);
		assert.equal(harness.abortCount, 1, "stale checkpoint must still abort the turn");
		const result = await harness.handlers.get("context_with_system")?.({ messages: [] }, harness.ctx);
		assert.match(result?.messages?.at(-1)?.content ?? "", /\[GOAL STALE goalId=ghost-goal\]/);
	} finally {
		fixture.cleanup();
	}
});

test("/goal-unfocus aborts a busy goal turn, blocks later tools, and prevents abort handlers from pausing it", async () => {
	const fixture = createFixture();
	const originalGoalFile = readFileSync(fixture.activePath);
	const harness = createHarness({
		cwd: fixture.cwd,
		idle: false,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "created") }],
	});
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.commands.get("goal-unfocus")!.handler("", harness.ctx);
		assert.equal(harness.abortCount, 1);
		const gate = await harness.handlers.get("tool_call")?.({ toolName: "write", input: { path: "late.txt", content: "late" } }, harness.ctx);
		assert.equal(gate?.block, true);
		assert.match(gate?.reason ?? "", /already stopped earlier in this turn/);
		const abortedMessage = { role: "assistant", stopReason: "aborted", usage: { input: 0, output: 0 } };
		await harness.handlers.get("message_end")?.({ message: abortedMessage }, harness.ctx);
		await harness.handlers.get("turn_end")?.({ message: abortedMessage }, harness.ctx);
		await harness.handlers.get("agent_end")?.({ messages: [abortedMessage] }, harness.ctx);
		assert.deepEqual(readFileSync(fixture.activePath), originalGoalFile);
		assert.equal(readdirSync(path.join(fixture.cwd, ".pi", "goals", "archived")).length, 0);
	} finally {
		fixture.cleanup();
	}
});

test("/goal-unfocus preserves a paused goal and does not archive it", async () => {
	const fixture = createFixture({ status: "paused", autoContinue: false, pauseReason: "waiting" });
	const originalGoalFile = readFileSync(fixture.activePath);
	const harness = createHarness({
		cwd: fixture.cwd,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "created") }],
	});
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.commands.get("goal-unfocus")!.handler("", harness.ctx);
		assert.deepEqual(readFileSync(fixture.activePath), originalGoalFile);
		assert.equal(readdirSync(path.join(fixture.cwd, ".pi", "goals", "archived")).length, 0);
	} finally {
		fixture.cleanup();
	}
});

test("/goal-unfocus records explicit null focus when the active goal file disappeared", async () => {
	const fixture = createFixture();
	const harness = createHarness({
		cwd: fixture.cwd,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "selected") }],
	});
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		rmSync(fixture.activePath);
		await harness.commands.get("goal-unfocus")!.handler("", harness.ctx);
		assert.deepEqual(latestFocusEntry(harness.appendedEntries)?.data, {
			version: 1,
			focusedGoalId: null,
			reason: "unfocused",
		});
	} finally {
		fixture.cleanup();
	}
});

test("busy missing-file detachment still aborts and blocks the former goal turn", async () => {
	const fixture = createFixture();
	const harness = createHarness({
		cwd: fixture.cwd,
		idle: false,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "selected") }],
	});
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		rmSync(fixture.activePath);
		await harness.commands.get("goal-unfocus")!.handler("", harness.ctx);
		assert.equal(harness.abortCount, 1);
		const gate = await harness.handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo late" } }, harness.ctx);
		assert.equal(gate?.block, true);
	} finally {
		fixture.cleanup();
	}
});

test("already-unfocused command does not abort unrelated busy work", async () => {
	const fixture = createFixture();
	const harness = createHarness({
		cwd: fixture.cwd,
		idle: false,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(null, "unfocused") }],
	});
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.commands.get("goal-unfocus")!.handler("", harness.ctx);
		assert.equal(harness.abortCount, 0);
		assert.deepEqual(latestFocusEntry(harness.appendedEntries)?.data, {
			version: 1,
			focusedGoalId: null,
			reason: "unfocused",
		});
	} finally {
		fixture.cleanup();
	}
});

/** The ACTIVE goal state now spans two request-only tails (policy plus counters); match the tail pair. */
const promptIncludes = (prompt: { messages?: { content: unknown }[] } | undefined, text: string): boolean =>
	(prompt?.messages ?? []).slice(-2).some(message => typeof message.content === "string" && message.content.includes(text));

test("one session can unfocus while another remains focused on the shared goal", async () => {
	const fixture = createFixture();
	const focusEntry = { type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "selected") };
	const first = createHarness({ cwd: fixture.cwd, sessionEntries: [focusEntry] });
	const second = createHarness({ cwd: fixture.cwd, sessionEntries: [focusEntry] });
	try {
		await first.handlers.get("session_start")?.({ reason: "startup" }, first.ctx);
		await second.handlers.get("session_start")?.({ reason: "startup" }, second.ctx);
		await first.commands.get("goal-unfocus")!.handler("", first.ctx);

		await first.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "hello" }, first.ctx);
		const firstPrompt = await first.handlers.get("context_with_system")?.({ messages: [] }, first.ctx);
		await second.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "continue" }, second.ctx);
		const secondPrompt = await second.handlers.get("context_with_system")?.({ messages: [] }, second.ctx);
		assert.equal(hasUnfocusedReminder(firstPrompt), false, "an unfocused session must not receive the reminder");
	assert.ok(promptIncludes(secondPrompt, `[PI GOAL ACTIVE goalId=${fixture.goal.id}]`));
		assert.equal(existsSync(path.join(fixture.cwd, ".pi", "goals", "goal_events.jsonl")), false);
	} finally {
		fixture.cleanup();
	}
});

test("autoSelectSingleGoal opt-in focuses one goal on resume when no focus entry exists", async () => {
	const fixture = createFixture({}, { autoSelectSingleGoal: true, disabled: true });
	const harness = createHarness({ cwd: fixture.cwd, hasUI: true, sessionEntries: [] });
	try {
		await harness.handlers.get("session_start")?.({ reason: "resume" }, harness.ctx);
		assert.equal(harness.selectCount, 0);
		await harness.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "continue" }, harness.ctx);
		const prompt = await harness.handlers.get("context_with_system")?.({ messages: [] }, harness.ctx);
	assert.ok(promptIncludes(prompt, `[PI GOAL ACTIVE goalId=${fixture.goal.id}]`));
	} finally {
		fixture.cleanup();
	}
});

test("the null entry produced by unfocus survives resume/tree and suppresses opt-in auto-selection", async () => {
	const fixture = createFixture({}, { autoSelectSingleGoal: true, disabled: true });
	const producer = createHarness({
		cwd: fixture.cwd,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "selected") }],
	});
	try {
		await producer.handlers.get("session_start")?.({ reason: "startup" }, producer.ctx);
		await producer.commands.get("goal-unfocus")!.handler("", producer.ctx);
		const producedEntry = latestFocusEntry(producer.appendedEntries);
		assert.ok(producedEntry);
		const sessionEntries = [{ type: "custom", customType: producedEntry.customType, data: producedEntry.data }];

		const resumed = createHarness({ cwd: fixture.cwd, hasUI: true, sessionEntries });
		await resumed.handlers.get("session_start")?.({ reason: "resume" }, resumed.ctx);
		await resumed.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "hello" }, resumed.ctx);
		let prompt = await resumed.handlers.get("context_with_system")?.({ messages: [] }, resumed.ctx);
		assert.equal(hasUnfocusedReminder(prompt), false, "one open goal must not be announced or auto-selected despite the opt-in setting");
		assert.doesNotMatch(prompt?.messages?.at(-1)?.content ?? "", /\[PI GOAL ACTIVE/);

		sessionEntries.splice(0, sessionEntries.length, {
			type: "custom",
			customType: "pi-goal-focus",
			data: goalFocusDetails(fixture.goal.id, "selected"),
		});
		await resumed.handlers.get("session_tree")?.({ newLeafId: "focused-branch", oldLeafId: "unfocused-branch" }, resumed.ctx);
		await resumed.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "focused branch" }, resumed.ctx);
		prompt = await resumed.handlers.get("context_with_system")?.({ messages: [] }, resumed.ctx);
	assert.ok(promptIncludes(prompt, `[PI GOAL ACTIVE goalId=${fixture.goal.id}]`));

		sessionEntries.splice(0, sessionEntries.length, {
			type: "custom",
			customType: producedEntry.customType,
			data: producedEntry.data,
		});
		await resumed.handlers.get("session_tree")?.({ newLeafId: "unfocused-branch", oldLeafId: "focused-branch" }, resumed.ctx);
		await resumed.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "after tree" }, resumed.ctx);
		prompt = await resumed.handlers.get("context_with_system")?.({ messages: [] }, resumed.ctx);
		assert.equal(hasUnfocusedReminder(prompt), false, "returning to the unfocused branch must not re-announce open goals");
		assert.doesNotMatch(prompt?.messages?.at(-1)?.content ?? "", /\[PI GOAL ACTIVE/);

		const secondGoal = createGoal({ objective: "Second shared goal", autoContinue: true, sisyphus: false });
		const writtenSecondGoal = writeActiveGoalFile({ cwd: fixture.cwd } as ExtensionContext, secondGoal);
		sessionEntries.splice(0, sessionEntries.length, {
			type: "custom",
			customType: "pi-goal-focus",
			data: goalFocusDetails(writtenSecondGoal.id, "selected"),
		});
		await resumed.handlers.get("session_tree")?.({ newLeafId: "second-goal-branch", oldLeafId: "unfocused-branch" }, resumed.ctx);
		await resumed.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "second goal" }, resumed.ctx);
		prompt = await resumed.handlers.get("context_with_system")?.({ messages: [] }, resumed.ctx);
	assert.ok(promptIncludes(prompt, `[PI GOAL ACTIVE goalId=${writtenSecondGoal.id}]`));

		sessionEntries.splice(0, sessionEntries.length, {
			type: "custom",
			customType: producedEntry.customType,
			data: producedEntry.data,
		});
		const multiGoalResume = createHarness({ cwd: fixture.cwd, hasUI: true, sessionEntries });
		await multiGoalResume.handlers.get("session_start")?.({ reason: "resume" }, multiGoalResume.ctx);
		assert.equal(multiGoalResume.selectCount, 0, "resume must not prompt to replace an explicit null focus");
	} finally {
		fixture.cleanup();
	}
});

test("an approved completion audit cannot complete or archive a goal after unfocus", async () => {
	const fixture = createFixture({}, { autoSelectSingleGoal: false });
	const originalGoalFile = readFileSync(fixture.activePath);
	let resolveAudit!: (value: unknown) => void;
	let auditSignal: AbortSignal | undefined;
	let auditStarted!: () => void;
	const started = new Promise<void>((resolve) => { auditStarted = resolve; });
	const audit = new Promise<unknown>((resolve) => { resolveAudit = resolve; });
	const harness = createHarness({
		cwd: fixture.cwd,
		idle: false,
		runCompletionAuditor: async (args: { signal?: AbortSignal }) => {
			auditSignal = args.signal;
			auditStarted();
			return audit;
		},
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "created") }],
	});
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		await harness.handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "finish" }, harness.ctx);
		const complete = harness.tools.get("update_goal");
		const completionPromise = complete.execute("complete-1", {
			status: "complete",
		}, undefined, undefined, harness.ctx);
		await started;
		await harness.commands.get("goal-unfocus")!.handler("", harness.ctx);
		assert.equal(auditSignal?.aborted, true);
		resolveAudit({ approved: true, disapproved: false, output: "Looks good\n<approved/>", model: "mock" });
		const result = await completionPromise;
		assert.match(result.content[0]?.text ?? "", /Goal completion cancelled because goal .* is no longer focused/);
		await harness.handlers.get("turn_end")?.({ message: { role: "assistant", stopReason: "stop", usage: { input: 0, output: 0 } } }, harness.ctx);
		assert.deepEqual(readFileSync(fixture.activePath), originalGoalFile);
		assert.equal(readdirSync(path.join(fixture.cwd, ".pi", "goals", "archived")).length, 0);
		const ledger = readFileSync(path.join(fixture.cwd, ".pi", "goals", "goal_events.jsonl"), "utf8");
		const outcomes = ledger.trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === "audit_result");
		assert.equal(outcomes.length, 1);
		assert.equal(outcomes[0].verdict, "error");
		assert.equal(outcomes[0].goalId, fixture.goal.id);
		assert.match(outcomes[0].report, /focus changed/i);
		assert.doesNotMatch(ledger, /"type":"goal_completed"/);
	} finally {
		fixture.cleanup();
	}
});

test("an async task-list confirmation cannot mutate the goal after unfocus", async () => {
	const fixture = createFixture();
	const originalGoalFile = readFileSync(fixture.activePath);
	let resolveDialog!: (value: unknown) => void;
	const dialog = new Promise<unknown>((resolve) => { resolveDialog = resolve; });
	const harness = createHarness({
		cwd: fixture.cwd,
		hasUI: true,
		idle: false,
		custom: () => dialog,
		sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "created") }],
	});
	try {
		await harness.handlers.get("session_start")?.({ reason: "startup" }, harness.ctx);
		const proposal = harness.tools.get("set_goal_tasks");
		assert.ok(proposal);
		const proposalPromise = proposal.execute("call-1", {
			tasks: [{ id: "t1", title: "Must not be applied" }],
			block_completion: false,
		}, undefined, undefined, harness.ctx);
		await new Promise((resolve) => setImmediate(resolve));
		await harness.commands.get("goal-unfocus")!.handler("", harness.ctx);
		resolveDialog({
			cancelled: false,
			questions: [],
			answers: [{ id: "confirm", question: "Confirm Goal Draft", answer: "Confirm — create this goal now", wasCustom: false }],
			auditorEnabled: true,
		});
		const result = await proposalPromise;
		assert.match(result.content[0]?.text ?? "", /cancelled because goal .* is no longer focused/);
		assert.deepEqual(readFileSync(fixture.activePath), originalGoalFile);
	} finally {
		fixture.cleanup();
	}
});

test("restoring default-pool focus cannot select a same-ID goal in an external pool", async () => {
	const fixture = createFixture();
	try {
		const external = path.join(fixture.cwd, "external-pool");
		writeFileSync(path.join(fixture.cwd, ".pi/pi-goal-x-settings.json"), JSON.stringify({ goalsRoot: external, disabled: true }));
		invalidateGoalSettingsCache();
		writeActiveGoalFile(goalStorageContext({ cwd: fixture.cwd }), fixture.goal);
		const h = createHarness({ cwd: fixture.cwd, sessionEntries: [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "selected") }] });
		await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);
		const result = await h.handlers.get("context_with_system")?.({ messages: [] }, h.ctx);
		assert.equal(hasUnfocusedReminder(result), false);
		assert.doesNotMatch(JSON.stringify(result ?? null), /PI GOAL ACTIVE/);
	} finally { fixture.cleanup(); invalidateGoalSettingsCache(); }
});

test("on resume, only the terminal asks which open goal to focus", async () => {
	const fixture = createFixture();
	writeActiveGoalFile({ cwd: fixture.cwd } as ExtensionContext, createGoal({ objective: "Second shared goal", autoContinue: true, sisyphus: false }));
	try {
		const tui = createHarness({ cwd: fixture.cwd, hasUI: true, mode: "tui", sessionEntries: [] });
		await tui.emit("session_start", { reason: "resume" });
		assert.equal(tui.selectCount, 1, "the terminal asks which goal to focus");

		const rpc = createHarness({ cwd: fixture.cwd, hasUI: true, mode: "rpc", sessionEntries: [] });
		await rpc.emit("session_start", { reason: "resume" });
		assert.equal(rpc.selectCount, 0, "RPC does not wait on a dialog during session_start");
		assert.equal(latestFocusEntry(rpc.appendedEntries), undefined, "no focus is recorded");
	} finally {
		fixture.cleanup();
	}
});

test("on resume, only the terminal asks whether to resume a paused goal", async () => {
	const fixture = createFixture({ status: "paused", pauseReason: "waiting on access" });
	const sessionEntries = [{ type: "custom", customType: "pi-goal-focus", data: goalFocusDetails(fixture.goal.id, "created") }];
	try {
		const tui = createHarness({ cwd: fixture.cwd, hasUI: true, mode: "tui", sessionEntries });
		await tui.emit("session_start", { reason: "resume" });
		assert.equal(tui.confirmCount, 1, "the terminal asks whether to resume");

		const rpc = createHarness({ cwd: fixture.cwd, hasUI: true, mode: "rpc", sessionEntries });
		await rpc.emit("session_start", { reason: "resume" });
		assert.equal(rpc.confirmCount, 0, "RPC does not wait on a dialog during session_start");
		assert.match(readFileSync(fixture.activePath, "utf8"), /"status": "paused"/, "the goal stays paused");
	} finally {
		fixture.cleanup();
	}
});

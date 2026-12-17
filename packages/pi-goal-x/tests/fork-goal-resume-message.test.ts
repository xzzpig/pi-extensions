import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerGoalCommands } from "../extensions/goal-commands.ts";
import type { GoalCore } from "../extensions/goal-state.ts";
import { GOAL_WORKFLOW_BEFORE_RESUME_EVENT, type GoalWorkflowResumeEvent } from "../extensions/goal-workflow-resume.ts";

function fixture(t: TestContext, admission = true) {
	const calls: unknown[] = [];
	const notices: string[] = [];
	let focusRevision = 0;
	const state = { goal: { id: "target" } as { id: string } | null, get focusRevision() { return focusRevision; } };
	const focus = (id: string) => { state.goal = { id }; focusRevision++; };
	const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
	let prepareResume: ((event: GoalWorkflowResumeEvent) => void) | undefined;
	const goalsById = new Map();
	const setFocus = t.mock.fn(focus);
	const core = {
		pi: {
			events: { emit: (channel: string, event: GoalWorkflowResumeEvent) => {
				if (channel === GOAL_WORKFLOW_BEFORE_RESUME_EVENT) prepareResume?.(event);
			} },
			on: () => () => {},
			registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => commands.set(name, def.handler),
			sendUserMessage: (message: string) => calls.push(["user", message]),
		},
		state: Object.assign(state, {
			goalsById, openGoals: () => [...goalsById.values()],
			focusToken: (goalId: string) => ({ goalId, revision: focusRevision }),
			isTokenCurrent: ({ goalId, revision }: {goalId: string; revision: number}) => goalId === state.goal?.id && revision === focusRevision,
			enterModal: () => {}, exitModal: () => {},
		}),
		focus: {setFocus},
		scheduler: { resume: (_ctx: unknown, mode: string) => { calls.push(["resume", mode]); return admission; } },
		goalService: { appendEvents: () => calls.push("ledger") },
		reconcileFocusedGoalFromDisk: () => true,
		sessionOwner: {},
	};
	const ctx = {
		hasUI: true,
		sessionManager: { getSessionId: () => "resume-fixture", getBranch: () => [] },
		isIdle: () => true,
		ui: { notify: (text: string) => notices.push(text), select: async (_title: string, options: string[]) => options[0] },
		waitForIdle: t.mock.fn(async () => { calls.push("idle"); }),
	};
	registerGoalCommands(core as unknown as GoalCore);
	const resume = (args: string) => commands.get("goal-resume")!(args, ctx as unknown as ExtensionCommandContext);
	return { core, ctx, resume, calls, notices, focus, changeFocus: () => focus("replacement"),
		onPrepareResume: (callback: (event: GoalWorkflowResumeEvent) => void) => { prepareResume = callback; } };
}

test("an idle resume sends the message once before resume", async t => {
	const f = fixture(t);
	await f.resume("先定位失败用例\n不要改接口");
	assert.deepEqual(f.calls, [["user", "先定位失败用例\n不要改接口"], ["resume", "user-message"], "ledger"]);
});

for (const args of ["", " \t\n"]) test(`resume without a message preserves kickoff (${JSON.stringify(args)})`, async t => {
	const f = fixture(t);
	await f.resume(args);
	assert.deepEqual(f.calls, [["resume", "kickoff"], "ledger"]);
});

test("a rejected resume does not drop user text", async t => {
	const f = fixture(t, false);
	await f.resume("correction");
	assert.deepEqual(f.calls, [["user", "correction"], ["resume", "user-message"]]);
});

test("the message is independent but workflow refusal prevents resume", async t => {
	const f = fixture(t);
	const requested = Promise.withResolvers<void>();
	const refusal = Promise.withResolvers<{ ok: false; reason: string }>();
	f.onPrepareResume(event => {
		assert.equal(event.goalId, "target");
		event.prepare(() => { requested.resolve(); return refusal.promise; });
	});
	const resuming = f.resume("correction");
	await requested.promise;
	assert.deepEqual(f.calls, [["user", "correction"]]);
	refusal.resolve({ ok: false, reason: "Workflow policy refused" });
	await resuming;
	assert.deepEqual(f.calls, [["user", "correction"]]);
	assert.match(f.notices.at(-1)!, /Workflow policy refused/);
});

for (const change of ["focus", "session"]) test(`workflow preparation cannot resume a changed ${change}`, async t => {
	const f = fixture(t);
	f.onPrepareResume(event => event.prepare(async () => {
		if (change === "focus") f.changeFocus();
		else f.core.sessionOwner = {};
		return { ok: true, isCurrent: () => true, release: () => {} };
	}));
	await f.resume("correction");
	assert.deepEqual(f.calls, [["user", "correction"]]);
});

for (const change of ["focus", "round trip", "session"] as const) test(`resume rejects a ${change} change between selection and command continuation`, async t => {
	const f = fixture(t);
	f.core.state.goal = null;
	for (const id of ["target", "replacement"]) {
		f.core.state.goalsById.set(id, { id, objective: id, status: "paused", usage: {} });
	}
	f.ctx.waitForIdle.mock.mockImplementation(async () => {});
	f.core.focus.setFocus.mock.mockImplementation(id => {
		f.focus(id);
		// The selector has focused the target, but the command has not resumed from await.
		queueMicrotask(() => {
			if (change === "session") f.core.sessionOwner = {};
			else {
				f.changeFocus();
				if (change === "round trip") f.focus(id);
			}
		});
	});
	await f.resume("correction");
	assert.equal(f.core.focus.setFocus.mock.calls[0]?.arguments[0], "target");
	assert.deepEqual(f.calls, [["user", "correction"]]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerSubagentNotify, { createCompletionSendRegistry, PENDING_NOTICE_ENTRY } from "../../src/runs/background/notify.ts";
import { BEFORE_COMPLETION_WAKE } from "../../src/runs/background/fork-completion-wake-gate.ts";

function fixture() {
	const listeners = new Map<string, (data: unknown) => void>();
	const events: ExtensionAPI["events"] = {
		on(name, listener) { listeners.set(name, listener); return () => { listeners.delete(name); }; },
		emit(name, data) { listeners.get(name)?.(data); },
	};
	const sent: Array<{ type: string; display: boolean | undefined; trigger: boolean | undefined }> = [];
	const timers: Array<() => void> = [];
	const notifier = registerSubagentNotify({ events, isHeld: () => false, sendMessage(message, options) {
		sent.push({ type: message.customType, display: message.display, trigger: options?.triggerTurn });
		return false;
	} }, { currentSessionId: "/parent.jsonl", completionOwnerId: "owner-a" }, {
		sendRegistry: createCompletionSendRegistry(),
		batchConfig: { enabled: true },
		timers: { setTimeout(fn) { timers.push(fn); return fn; }, clearTimeout() {} },
	});
	events.on(BEFORE_COMPLETION_WAKE, (data) => {
		const fact = data as { nativeSessionId: string; runId: string; asyncDir: string; defer(): void };
		if (fact.nativeSessionId === "/parent.jsonl" && fact.runId === "owned" && fact.asyncDir === "/owned") fact.defer();
	});
	return { notifier, sent, timers };
}

test("owned visible completion does not create or cancel an unrelated wake in the same batch", async () => {
	const f = fixture();
	try {
		const base = { agent: "worker", source: "async" as const, success: true, sessionId: "/parent.jsonl", completionOwnerId: "owner-a" };
		const completions = [f.notifier.deliver({ ...base, id: "owned", asyncDir: "/owned" }), f.notifier.deliver({ ...base, id: "ordinary", asyncDir: "/ordinary" })];
		f.notifier.flush();
		assert.deepEqual(await Promise.all(completions), [true, true]);
		assert.deepEqual(f.sent, [
			{ type: "subagent-notify", display: true, trigger: false },
			{ type: "subagent-notify", display: false, trigger: true },
		]);
	} finally { f.notifier.dispose(); }
});

test("replayed shutdown notice rechecks ownership and remains visible without a wake", () => {
	const f = fixture();
	try {
		f.notifier.bindSession({ getSessionId: () => "session-uuid", getBranch: () => [{ type: "custom", id: "entry", parentId: null, timestamp: "2026-11-20T00:00:00Z", customType: PENDING_NOTICE_ENTRY,
			data: { message: { customType: "subagent-notify", content: "Owned worker finished", display: false, details: { runs: [{ runId: "owned", source: "async", asyncDir: "/owned" }] } } },
		}] });
		assert.equal(f.timers.length, 1);
		f.timers[0]!();
		assert.deepEqual(f.sent, [{ type: "subagent-notify", display: true, trigger: false }]);
		assert.equal(f.notifier.hasPendingWake(), false);
	} finally { f.notifier.dispose(); }
});

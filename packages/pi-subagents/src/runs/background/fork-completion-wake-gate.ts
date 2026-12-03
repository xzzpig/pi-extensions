import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const BEFORE_COMPLETION_WAKE = "subagent:before-completion-wake:v1";

interface WakeIdentity {
	source?: "async" | "foreground";
	runId?: string;
	asyncDir?: string;
}

export function completionWakeDeferred(events: ExtensionAPI["events"], sessionId: string | null | undefined, run: WakeIdentity): boolean {
	if (!sessionId || run.source === "foreground" || !run.runId || !run.asyncDir) return false;
	let deferred = false;
	events.emit(BEFORE_COMPLETION_WAKE, Object.freeze({
		version: 1,
		nativeSessionId: sessionId,
		runId: run.runId,
		asyncDir: run.asyncDir,
		defer: () => { deferred = true; },
	}));
	return deferred;
}

export function partitionCompletionWakes<T extends { sessionId: string; triggerTurn: boolean; details: WakeIdentity }>(events: ExtensionAPI["events"], items: readonly T[]) {
	const regular: T[] = [];
	const visible: Array<T & { displayOnly: true }> = [];
	for (const item of items) {
		if (item.triggerTurn && completionWakeDeferred(events, item.sessionId, item.details)) visible.push({ ...item, triggerTurn: false, displayOnly: true });
		else regular.push(item);
	}
	return { regular, visible };
}

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Details } from "../shared/types.ts";

export const NATIVE_NOT_STARTED_EVENT = "subagent:native-not-started:v1";
export type NativeRejectionReason = "parameters" | "workflow-source";
export interface NativeNotStarted {
	version: 1;
	parentSessionId: string;
	parentSessionFile: string;
	dispatchToolCallId: string;
	reason: NativeRejectionReason;
}

// Only call from an explicit refusal before handing work to any scheduler or
// starting a child. Do not infer this fact from an arbitrary error result.
export function nativeNotStarted(
	ctx: Pick<ExtensionContext, "sessionManager">,
	dispatchToolCallId: string,
	action: unknown,
	reason: NativeRejectionReason,
): NativeNotStarted | undefined {
	if (action !== undefined || !dispatchToolCallId) return;
	const parentSessionId = ctx.sessionManager?.getSessionId();
	const parentSessionFile = ctx.sessionManager?.getSessionFile();
	if (!parentSessionId || !parentSessionFile) return;
	return { version: 1, parentSessionId, parentSessionFile, dispatchToolCallId, reason };
}

const refusals = new WeakSet<object>();

export function markPrelaunchRefusal(
	result: AgentToolResult<Details>,
	ctx: Pick<ExtensionContext, "sessionManager">,
	id: string,
	action: unknown,
	reason: NativeRejectionReason,
): AgentToolResult<Details> {
	const fact = nativeNotStarted(ctx, id, action, reason);
	if (fact && result.isError === true) {
		// Result details are available to public executor callers. Pi's public
		// tool converts logical errors to throws; its event bridge below carries
		// the same fact without changing the canonical error semantics.
		const annotated = { ...result, details: { ...result.details, nativeNotStarted: fact } };
		refusals.add(fact);
		return annotated;
	}
	return result;
}

export function prelaunchRefusalOf(result: AgentToolResult<Details>): NativeNotStarted | undefined {
	const fact = (result.details as Details & { nativeNotStarted?: NativeNotStarted }).nativeNotStarted;
	return fact && refusals.has(fact) ? fact : undefined;
}

export function lowerNativeToolInput<T>(
	lower: () => T,
	publish: (fact: NativeNotStarted) => void,
	ctx: Pick<ExtensionContext, "sessionManager">,
	id: string,
	action: unknown,
): T {
	try {
		return lower();
	} catch (error) {
		const fact = nativeNotStarted(ctx, id, action, "parameters");
		if (fact) publish(fact);
		throw error;
	}
}

/**
 * Fork-only provider-error recovery classification.
 *
 * Goal-level recovery retries an assistant error only when the built-in
 * classifier calls it transient, or when the operator configured matching text
 * in `networkRecovery.recoverableErrors` (openspec change
 * configure-goal-provider-error-recovery). Two invariants:
 *
 *  - the built-in quota/billing deny list stays authoritative, so a configured
 *    pattern can never turn a deterministic failure into a retry loop;
 *  - a settings read failure degrades to the built-in classifier and never
 *    breaks the turn.
 *
 * The upstream classifier in goal-format.ts is untouched apart from the
 * deny-list accessor this module calls.
 */
import { isErrorAssistantMessage, isNetworkErrorAssistantMessage, isNonTransientProviderErrorText } from "./goal-format.ts";
import { asRecord } from "./goal-record.ts";
import { loadGoalSettings } from "./goal-settings.ts";

/** Same text the built-in classifier inspects, so both agree on one message. */
function providerErrorText(message: unknown): string {
	const raw = asRecord(message);
	return [raw?.rawStopReason, raw?.errorMessage]
		.filter((value): value is string => typeof value === "string")
		.join(" ");
}

/** Configured recoverable text as stored (the reader, not the matcher, owns I/O). */
function readConfiguredRecoverableErrors(cwd: string): string[] {
	return loadGoalSettings(cwd).networkRecovery?.recoverableErrors ?? [];
}

/**
 * True when this turn's messages contain a provider failure that goal-level
 * recovery may retry: either a built-in transient error, or an assistant error
 * whose text contains a configured recoverable literal (and is not denied by
 * the built-in quota/billing list).
 *
 * `readRecoverableErrors` is a test seam for the settings-read failure path; it
 * defaults to the layered settings read and never propagates an exception.
 */
export function hasRecoverableProviderError(
	cwd: string,
	messages: unknown[],
	readRecoverableErrors: (cwd: string) => string[] = readConfiguredRecoverableErrors,
): boolean {
	if (messages.some(isNetworkErrorAssistantMessage)) return true;
	let patterns: string[];
	try {
		patterns = readRecoverableErrors(cwd).map((text) => text.toLowerCase());
	} catch {
		// Settings problems must never break the turn: keep the built-in policy.
		patterns = [];
	}
	if (patterns.length === 0) return false;
	return messages.some((message) => {
		if (!isErrorAssistantMessage(message)) return false;
		const text = providerErrorText(message);
		if (!text) return false;
		if (isNonTransientProviderErrorText(text)) return false;
		const lower = text.toLowerCase();
		return patterns.some((pattern) => lower.includes(pattern));
	});
}

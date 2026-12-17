/**
 * Lifecycle registry: every live side channel is reachable from the session
 * that owns it, so a focus change, session tree switch, reload or shutdown can
 * revoke its reply permission without touching the parent audit's own abort
 * plumbing (which is driven only by completion-focus changes).
 */
interface SidechannelLifecycleScope {
	invalidate(reason: string): void;
}

const lifecycleScopes = new Map<string, Set<SidechannelLifecycleScope>>();
// Owner index: an audit attempt belongs to exactly one goal, so a focus change or
// a goal-status change revokes only THAT goal's attempt.
const ownerScopes = new Map<string, Set<SidechannelLifecycleScope>>();

export function registerAuditSidechannelLifecycle(
	sessionId: string,
	ownerRunId: string,
	scope: SidechannelLifecycleScope,
): () => void {
	const set = lifecycleScopes.get(sessionId) ?? new Set<SidechannelLifecycleScope>();
	set.add(scope);
	lifecycleScopes.set(sessionId, set);
	const ownerKey = `${sessionId}\u0000${ownerRunId}`;
	const owned = ownerScopes.get(ownerKey) ?? new Set<SidechannelLifecycleScope>();
	owned.add(scope);
	ownerScopes.set(ownerKey, owned);
	return () => {
		const current = lifecycleScopes.get(sessionId);
		if (current) {
			current.delete(scope);
			if (current.size === 0) lifecycleScopes.delete(sessionId);
		}
		const mine = ownerScopes.get(ownerKey);
		if (!mine) return;
		mine.delete(scope);
		if (mine.size === 0) ownerScopes.delete(ownerKey);
	};
}

/**
 * Revoke the reply permission of every live side channel belonging to ONE audit
 * attempt's goal (focus change, goal leaving the active status). Scoped by
 * owner, so another goal's or another session's audit is never touched.
 */
export function invalidateAuditSidechannelsForOwner(
	sessionId: string | null,
	ownerRunId: string,
	reason: string,
): void {
	// Session-scoped when the caller knows its runtime session (the normal case);
	// without one, only scopes of that exact goal are touched, never another goal's.
	const keys = sessionId
		? [`${sessionId}\u0000${ownerRunId}`]
		: [...ownerScopes.keys()].filter((key) => key.endsWith(`\u0000${ownerRunId}`));
	for (const key of keys) {
		const owned = ownerScopes.get(key);
		if (!owned) continue;
		for (const scope of [...owned]) {
			try {
				scope.invalidate(reason);
			} catch {
				// Best effort: one broken scope must not block the others.
			}
		}
	}
}

/** Revoke reply permission for every live side channel of one session. */
export function invalidateAuditSidechannels(sessionId: string, reason: string): void {
	const set = lifecycleScopes.get(sessionId);
	if (!set) return;
	for (const scope of [...set]) {
		try {
			scope.invalidate(reason);
		} catch {
			// Invalidation must never throw into a lifecycle handler.
		}
	}
}

/** Revoke reply permission for every live side channel (focus-change seam). */
export function invalidateAllAuditSidechannels(reason: string): void {
	for (const sessionId of [...lifecycleScopes.keys()]) invalidateAuditSidechannels(sessionId, reason);
}

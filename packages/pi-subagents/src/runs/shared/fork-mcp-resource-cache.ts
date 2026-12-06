export interface AdapterMcpCachePolicy {
	ttlMs?: number;
	nonReusable?: true;
}

/** Only persist the adapter cache hints relevant to granting tools and matching filters. */
export function readAdapterMcpCachePolicy(entry: Record<string, unknown>): AdapterMcpCachePolicy {
	const policy: AdapterMcpCachePolicy = {};
	const { ttlMs } = entry;
	if (typeof ttlMs === "number" && Number.isSafeInteger(ttlMs) && ttlMs >= 0) policy.ttlMs = ttlMs;
	if (entry.cacheScope === "private" || entry.discoveryFailed) policy.nonReusable = true;
	return policy;
}

export function isAdapterMcpCacheFresh(policy: AdapterMcpCachePolicy, ageMs: number, maxAgeMs: number): boolean {
	if (policy.nonReusable || policy.ttlMs === 0) return false;
	if (policy.ttlMs === undefined) return ageMs <= maxAgeMs;
	return ageMs < Math.min(maxAgeMs, policy.ttlMs);
}

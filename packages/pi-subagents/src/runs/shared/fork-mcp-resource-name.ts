import { createHash } from "node:crypto";
import type { McpDirectToolGrantInput, McpGrantServerFacts, McpToolPrefix } from "./mcp-direct-tool-grant.ts";

export function mcpResourceBaseName(name: string): string {
	const normalized = name.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "").toLowerCase();
	if (!normalized) return "read_resource";
	return /^\d/.test(normalized) ? `read_resource_${normalized}` : `read_${normalized}`;
}

// pi-mcp-adapter fits the complete prefixed name, not the raw resource selector.
export function fitMcpResourceToolName(name: string): string {
	if (name.length <= 64) return name;
	const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
	return `${name.slice(0, 64 - hash.length - 1)}_${hash}`;
}

type FormatName = (name: string, server: string, prefix: McpToolPrefix) => string;
const knownModes = ["server", "short", "mcp"] as const;

function currentNames(name: string, server: string, prefix: McpToolPrefix, format: FormatName): Set<string> {
	const names = new Set([name]);
	for (const mode of new Set([prefix, ...knownModes])) {
		const joined = format(name, server, mode);
		names.add(joined);
		names.add(fitMcpResourceToolName(joined));
	}
	return names;
}

function legacyPrefix(server: string, mode: McpToolPrefix): string {
	if (mode === "none") return "";
	const name = mode === "short" ? server.replace(/-?mcp$/i, "") : server;
	const encoded = name.replace(/[^A-Za-z0-9]/gu, (char) => `_${char.codePointAt(0)!.toString(16)}_`);
	if (mode === "mcp") return `mcp__${encoded}`;
	return mode === "short" ? encoded || "mcp" : encoded;
}

function legacyResourceNames(baseName: string, server: string, prefix: McpToolPrefix, format: FormatName): Set<string> {
	const names = new Set<string>();
	for (const mode of new Set([prefix, ...knownModes])) {
		// The raw generated resource name is already ASCII and has no dashes or dots.
		const joined = format(baseName, server, mode);
		const legacy = legacyPrefix(server, mode);
		names.add(legacy ? `${legacy}_${baseName}` : baseName);
		names.add(joined.replace(/-/g, "_"));
		names.add(fitMcpResourceToolName(joined).replace(/-/g, "_"));
	}
	return names;
}

/** Match configured adapter resource filters, including conflict-aware legacy names.
 * Do not use the ordinary tool planner's convenience aliases for synthesized tools.
 */
export function createMcpResourceFilter(
	input: McpDirectToolGrantInput,
	normalizePrefix: (value: unknown) => McpToolPrefix,
	format: FormatName,
	globToRegExp: (pattern: string) => RegExp,
): (name: string, server: string, prefix: McpToolPrefix, facts: McpGrantServerFacts) => boolean {
	let allCurrent: Set<string> | undefined;
	const matchers = new Map<string, (name: string) => boolean>();
	const shadowedPatterns = new Map<string, boolean>();
	function collectCurrentNames(): Set<string> {
		const names = new Set<string>();
		for (const [server, facts] of Object.entries(input.servers)) {
			const metadata = input.metadata[server];
			if (!metadata) continue;
			const prefix = normalizePrefix(facts.toolPrefix ?? input.toolPrefix);
			const add = (name: string) => {
				for (const candidate of currentNames(name, server, prefix, format)) names.add(candidate);
			};
			for (const tool of metadata.tools ?? []) if (tool?.name && tool.modelVisible !== false) add(tool.name);
			if (facts.exposeResources !== false) {
				for (const resource of metadata.resources ?? []) if (resource?.name !== undefined) add(mcpResourceBaseName(resource.name));
			}
			for (const name of metadata.executorAppNames ?? []) add(name);
		}
		return names;
	}
	function matcher(pattern: string): (name: string) => boolean {
		let match = matchers.get(pattern);
		if (!match) {
			if (pattern.includes("*") || pattern.includes("?")) {
				const re = globToRegExp(pattern);
				match = (name) => re.test(name);
			} else match = (name) => name === pattern;
			matchers.set(pattern, match);
		}
		return match;
	}
	function isShadowed(pattern: string, match: (name: string) => boolean): boolean {
		const cached = shadowedPatterns.get(pattern);
		if (cached !== undefined) return cached;
		allCurrent ??= collectCurrentNames();
		const shadowed = pattern.includes("*") || pattern.includes("?")
			? hasMatchingName(allCurrent, match)
			: allCurrent.has(pattern);
		shadowedPatterns.set(pattern, shadowed);
		return shadowed;
	}
	return (baseName, server, prefix, facts) => {
		const includes = Array.isArray(facts.includeTools) ? facts.includeTools : undefined;
		const excludes = Array.isArray(facts.excludeTools) ? facts.excludeTools : undefined;
		if (!includes?.length && !excludes?.length) return true;
		const current = currentNames(baseName, server, prefix, format);
		let legacy: Set<string> | undefined;
		const matches = (patterns: readonly unknown[] | undefined): boolean => {
			for (const pattern of patterns ?? []) {
				if (typeof pattern !== "string") continue;
				const match = matcher(pattern);
				if (hasMatchingName(current, match)) return true;
				legacy ??= legacyResourceNames(baseName, server, prefix, format);
				if (!hasMatchingName(legacy, match)) continue;
				// No current name of this resource matched, so any current match
				// in the full catalog shadows this legacy spelling.
				if (!isShadowed(pattern, match)) return true;
			}
			return false;
		};
		return (!includes?.length || matches(includes)) && !matches(excludes);
	};
}

function hasMatchingName(names: Iterable<string>, match: (name: string) => boolean): boolean {
	for (const name of names) if (match(name)) return true;
	return false;
}

export function mcpCachedToolModelVisibility(visibility: unknown): { modelVisible?: boolean } {
	return Array.isArray(visibility) ? { modelVisible: visibility.includes("model") } : {};
}

export function mcpCachedExecutorAppNames(catalog: unknown): { executorAppNames?: string[] } {
	const tools = (catalog as { tools?: unknown } | null)?.tools;
	if (!Array.isArray(tools)) return {};
	const executorAppNames = tools.slice(0, 1_000).flatMap((item: unknown) => {
		const tool = item as { canonicalPath?: unknown; path?: unknown } | null;
		const name = tool?.canonicalPath;
		return typeof name === "string" && name !== "" && typeof tool?.path === "string" && !name.startsWith("executor.") ? [name] : [];
	});
	return executorAppNames.length ? { executorAppNames } : {};
}

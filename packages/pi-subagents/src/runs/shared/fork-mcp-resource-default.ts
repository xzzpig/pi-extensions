import type { McpConfig } from "./mcp-direct-tool-allowlist.ts";

export function applyMcpResourceDefault(config: McpConfig): McpConfig {
	const exposeResources = config.settings?.exposeResources;
	if (exposeResources === undefined) return config;

	// The effective value is part of the adapter's metadata cache hash.
	const mcpServers = Object.fromEntries(Object.entries(config.mcpServers).map(([name, server]) => [
		name, server.exposeResources === undefined ? { ...server, exposeResources } : server,
	]));
	return { ...config, mcpServers };
}

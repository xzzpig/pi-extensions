import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI) {
	const { default: adapter } = await import(process.env.PI_MCP_RESOURCE_REAL_ADAPTER!);
	// Keep the parent cache and launch request intact. Only the real adapter's
	// child-side selector omits the resource, so only it is missing at startup.
	if (process.env.PI_SUBAGENT_CHILD === "1") process.env.MCP_DIRECT_TOOLS = "fixture/get_guide";
	await adapter(pi);
}

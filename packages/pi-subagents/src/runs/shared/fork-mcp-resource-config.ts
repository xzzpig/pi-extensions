import type { McpServerDefinition } from "./mcp-config-sources.ts";

const literalFields = ["env", "cwd", "headers"] as const;
type LiteralField = typeof literalFields[number];
const literalPluginFields = Symbol("adapter plugin literal fields");
type ServerDefinition = McpServerDefinition & { [literalPluginFields]?: ReadonlySet<LiteralField> };

export function markLiteralAdapterFields(definition: ServerDefinition, fields: readonly LiteralField[]): McpServerDefinition {
	if (fields.length) definition[literalPluginFields] = new Set(fields);
	return definition;
}

export function isLiteralAdapterField(definition: ServerDefinition | undefined, field: LiteralField): boolean {
	return definition?.[literalPluginFields]?.has(field) === true;
}

const httpFields = ["url", "headers", "requestHeadersCommand", "caFile", "auth", "bearerToken", "bearerTokenEnv", "bearerTokenStore", "oauth", "httpTransport"] as const;
const processFields = ["command", "args", "env", "cwd", "pluginDataDir", "literalEnv", "inheritEnv"] as const;
const urlBoundFields = ["headers", "bearerToken", "bearerTokenEnv", "bearerTokenStore", "requestHeadersCommand", "caFile", "oauth"] as const;

function fieldsFromOtherTransports(override: McpServerDefinition): readonly string[] {
	if (typeof override.command === "string") return [...httpFields, "socket"];
	if (typeof override.url === "string") return [...processFields, "socket"];
	if (typeof override.socket === "string") return [...processFields, ...httpFields];
	return [];
}

/** Merge the effective server definition before checking the adapter metadata identity.
 * Preserve lower-source settings when omitted, without carrying credentials across endpoints.
 */
export function mergeAdapterMcpServerDefinitions(
	base: Readonly<Record<string, McpServerDefinition>>,
	next: Readonly<Record<string, McpServerDefinition>>,
): Record<string, McpServerDefinition> {
	const merged = new Map(Object.entries(base));
	for (const [name, override] of Object.entries(next)) {
		const previous = merged.get(name);
		merged.set(name, previous ? mergeAdapterServer(previous, override) : override);
	}
	return Object.fromEntries(merged);
}

function mergeAdapterServer(previous: McpServerDefinition, override: McpServerDefinition): McpServerDefinition {
	const inherited: ServerDefinition & Record<string, unknown> = { ...previous };
	for (const field of fieldsFromOtherTransports(override)) delete inherited[field];
	if (typeof override.url === "string" && override.url !== previous.url) {
		for (const field of urlBoundFields) delete inherited[field];
		if (typeof inherited.auth === "object") delete inherited.auth;
	}
	if (Object.hasOwn(override, "env") && isLiteralAdapterField(previous, "env")) delete inherited.literalEnv;
	const result: ServerDefinition = { ...inherited, ...override };
	delete result[literalPluginFields];
	return markLiteralAdapterFields(result, literalFields.filter((field) => {
		const owner = Object.hasOwn(override, field) ? override : inherited;
		return Object.hasOwn(owner, field) && isLiteralAdapterField(owner, field);
	}));
}
